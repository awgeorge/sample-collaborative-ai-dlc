import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createDatabase } from '../postgres/database.js';
import { createPostgresPlatform } from '../postgres/index.js';
import { artifact, humanArtifactScope } from './artifact-fixture.js';

let pool, platform;
beforeAll(async () => {
  pool = createDatabase({
    provider: 'local',
    connectionString: process.env.PLATFORM_TEST_DATABASE,
  });
  platform = await createPostgresPlatform({
    provider: 'local',
    pool,
    binding: {
      provider: 'local',
      adapterVersion: 1,
      schemaVersion: 1,
      workflowHost: 'contract-test',
      workflowVersion: '1',
      runtimeProfile: 'no-inference',
    },
  });
});
afterAll(async () => pool?.end());

const request = (f, actor = f.actor) =>
  platform.knowledge.requestQuorumEdit(f.scope, {
    actor,
    artifactId: f.source.id,
    changeDescription: '  Clarify the timeline.  ',
  });
const signals = (f) => platform.outbox.claim({ executionId: f.scope.intentId });
const planFor = (f) => ({
  summary: 'Timeline changes',
  items: [
    { artifactId: 'invented', action: 'update' },
    { artifactId: f.consumer.logicalKey, action: 'update', proposedChange: 'Adjust estimates' },
    { artifactId: f.consumer.logicalKey, action: 'verify-unaffected' },
  ],
});
async function pending(f = undefined) {
  const scene = f ?? (await humanArtifactScope(platform));
  const edit = await request(scene);
  const [signal] = await signals(scene);
  const input = signal.payload;
  const plan = planFor(scene);
  const review = () => platform.controllerActivities.recordQuorumPlan({ ...input, plan });
  const decide = (overrides = {}) =>
    platform.knowledge.decideQuorumEdit(scene.scope, {
      actor: scene.actor,
      editId: edit.editId,
      decision: 'approve',
      ...overrides,
    });
  const read = () => platform.controllerActivities.readQuorumEdit(input);
  const close = (fromState) =>
    platform.controllerActivities.closeQuorumEdit({ ...input, fromState });
  return { ...scene, edit, signal, input, review, decide, read, close };
}

it('serializes competing requests, verifies membership and hides the dedicated run', async () => {
  const f = await humanArtifactScope(platform);
  await expect(request(f, f.viewer)).rejects.toMatchObject({ statusCode: 403 });
  const results = await Promise.allSettled([request(f), request(f)]);
  expect(results.filter((r) => r.status === 'rejected')).toMatchObject([
    { reason: { code: 'quorum_edit_active' } },
  ]);
  const edit = results.find((r) => r.status === 'fulfilled').value;
  expect(edit).toMatchObject({
    state: 'PLANNING',
    requestedBy: f.actor.userId,
    artifactId: f.source.logicalKey,
    changeDescription: 'Clarify the timeline.',
  });
  const messages = await signals(f);
  expect(messages).toHaveLength(1);
  const [{ payload, runId, name }] = messages;
  expect(name).toBe('quorum-edit-requested');
  expect(payload).toEqual({ ...f.scope, runId, editId: edit.editId });
  expect(JSON.stringify(edit)).not.toContain(runId);
  expect(platform.knowledge.quorumActivities).toBeUndefined();
  for (const field of ['projectId', 'intentId', 'runId', 'editId']) {
    await expect(
      platform.controllerActivities.recordQuorumPlan({
        ...payload,
        [field]: randomUUID(),
        plan: planFor(f),
      }),
    ).rejects.toThrow();
  }
  await expect(
    platform.knowledge.editArtifact(f.scope, {
      actor: f.actor,
      artifactId: f.source.id,
      content: 'Manual edit',
      ifEditRevision: null,
      collaborationEpoch: f.source.collaborationEpoch,
    }),
  ).rejects.toMatchObject({ code: 'quorum_edit_active' });
});

it('reviews the whole closure, accepts only selected plan items and signals a single decision', async () => {
  const base = await humanArtifactScope(platform);
  const extra = await platform.knowledge.createArtifact(
    base.scope,
    artifact('extra', 'extra-stage'),
  );
  await platform.knowledge.linkArtifacts(base.scope, {
    sourceId: extra.logicalKey,
    targetId: base.consumer.logicalKey,
    relation: 'DERIVED_FROM',
    provenance: { test: true },
  });
  const f = await pending(base);
  await expect(f.decide()).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
  const proposed = await f.review();
  expect(await f.review()).toEqual(proposed);
  expect(proposed).toMatchObject({
    state: 'AWAITING_APPROVAL',
    plan: {
      items: [
        { artifactId: f.consumer.logicalKey, action: 'update' },
        { artifactId: extra.logicalKey, action: 'verify-unaffected', unassessed: true },
      ],
    },
  });
  await expect(
    platform.controllerActivities.recordQuorumPlan({ ...f.input, plan: { items: [] } }),
  ).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
  await expect(f.decide({ actor: f.viewer })).rejects.toMatchObject({ statusCode: 403 });
  const choose = () =>
    f.decide({ approvedArtifactIds: ['invented', f.consumer.logicalKey, f.consumer.logicalKey] });
  const outcomes = await Promise.allSettled([choose(), choose()]);
  expect(outcomes.filter((r) => r.status === 'rejected')).toMatchObject([
    { reason: { code: 'CONDITION_FAILED' } },
  ]);
  expect(await f.read()).toMatchObject({
    state: 'APPLYING',
    approvedArtifactIds: [f.consumer.logicalKey],
    decidedBy: f.actor.userId,
  });
  expect(await signals(f)).toMatchObject([
    { name: 'quorum-edit-decided', runId: f.signal.runId, payload: f.input },
  ]);
  await expect(f.close('AWAITING_APPROVAL')).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
  const records = await platform.execution.getExecutionRecords(f.scope.intentId);
  expect(records.events.map((event) => event.eventType).toSorted()).toEqual([
    'v2.quorum_edit.decided',
    'v2.quorum_edit.plan_ready',
    'v2.quorum_edit.requested',
  ]);
});

it.each(['PLANNING', 'AWAITING_APPROVAL', 'APPLYING'])(
  'closes a %s failure once and retires late activity work',
  async (state) => {
    const f = await pending();
    if (state !== 'PLANNING') await f.review();
    if (state === 'APPLYING') await f.decide();
    const end = await f.close(state);
    expect(end.state).toBe(state === 'AWAITING_APPROVAL' ? 'CANCELLED' : 'FAILED');
    expect(await f.close(state)).toEqual(end);
    await expect(f.decide()).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
    expect((await request(f)).state).toBe('PLANNING');
    expect((await f.read()).state).toBe(end.state);
  },
);

it('detects a replaced downstream document but still allows rejection', async () => {
  const f = await pending();
  await f.review();
  await platform.knowledge.createArtifact(
    f.scope,
    artifact('consumer', 'consumer-stage', 'New text'),
  );
  await expect(f.decide()).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
  expect(await f.decide({ decision: 'reject' })).toMatchObject({
    state: 'REJECTED',
    approvedArtifactIds: [],
  });
  expect((await request(f)).state).toBe('PLANNING');
});
