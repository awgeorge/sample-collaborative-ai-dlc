import { localCollector } from './telemetry-fixture.js';
import { generateStagePolicies } from '../../stage-responsibilities.js';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createPostgresArtifactRepository } from '../postgres/artifacts.js';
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
    const actions = atTime(Date.parse((await f.read()).updatedAt) + 72 * 3600_000).quorumActivities;
    if (state === 'AWAITING_APPROVAL')
      await expect(f.close(state)).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
    const end = await actions.closeQuorumEdit({ ...f.input, fromState: state });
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

const work = (f, phase, fields) =>
  platform.controllerActivities.readQuorumWork({ ...f.input, phase, ...fields });

const candidate = (row, content = '# Updated\n') => ({ artifactId: row.logicalKey, content });
const apply = (f, rewrites, overrides = {}) =>
  platform.controllerActivities.applyQuorumEdit({ ...f.input, rewrites, ...overrides });
const readDocument = (f, row, revision) =>
  platform.knowledge.getArtifactContent(f.scope, { artifactId: row.logicalKey, revision });

it('applies approved changes once, rotates collaboration epochs and preserves parked steering and history', async () => {
  const f = await pending();
  const changes = [candidate(f.source), candidate(f.consumer, '# New estimates\n')];
  await f.review();
  await expect(apply(f, changes)).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
  await f.decide();
  await expect(apply(f, changes, { runId: randomUUID() })).rejects.toMatchObject({
    code: 'CONDITION_FAILED',
  });
  const [first, second] = await Promise.all([apply(f, changes), apply(f, changes)]);
  expect(first).toEqual(second);
  expect(first).toMatchObject({
    state: 'SUCCEEDED',
    updatedArtifactIds: [f.consumer.logicalKey],
    verifiedArtifactIds: [],
    failedArtifactIds: [],
  });
  for (const row of [f.source, f.consumer]) {
    const next = await readDocument(f, row);
    expect(next).toMatchObject({
      revision: 2,
      editOrigin: 'quorum',
      editedBy: 'quorum',
      staleSince: null,
    });
    expect(next.collaborationEpoch).not.toBe(row.collaborationEpoch);
    expect((await readDocument(f, row, 1)).content).toBe(row.content);
    await expect(
      platform.knowledge.editArtifact(f.scope, {
        artifactId: row.logicalKey,
        content: 'Old autosave',
        actor: f.actor,
        collaborationEpoch: row.collaborationEpoch,
        ifEditRevision: null,
      }),
    ).rejects.toMatchObject({ code: 'artifact_replaced' });
  }
  const records = await platform.execution.getExecutionRecords(f.scope.intentId);
  expect(records.steering).toMatchObject([{ kind: 'artifact-edit', createdBy: f.actor.userId }]);
  expect(records.steering[0].message).toContain(f.consumer.logicalKey);
  expect(
    records.events.filter((event) => event.eventType === 'v2.quorum_edit.succeeded'),
  ).toHaveLength(1);
  await expect(apply(f, [candidate(f.source, 'Different')])).rejects.toMatchObject({
    code: 'CONDITION_FAILED',
  });
});

it('never accepts extra or duplicate rewrites and leaves unchecked documents stale', async () => {
  const f = await pending();
  await f.review();
  await f.decide({ approvedArtifactIds: [] });
  const target = candidate(f.source);
  for (const other of [candidate(f.consumer), target, { artifactId: 'unknown', content: 'forged' }])
    await expect(apply(f, [target, other])).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
  expect((await readDocument(f, f.source)).revision).toBe(1);
  await apply(f, [target]);
  expect(await readDocument(f, f.consumer)).toMatchObject({
    revision: 1,
    staleReason: `edit:${f.source.logicalKey}:${f.edit.editId}`,
  });
});

it('uses the approved verify action and refuses a rewrite in its place', async () => {
  const f = await pending();
  await platform.controllerActivities.recordQuorumPlan({
    ...f.input,
    plan: {
      items: [
        {
          artifactId: f.consumer.logicalKey,
          action: 'verify-unaffected',
          rationale: 'No timeline dependency',
        },
      ],
    },
  });
  await f.decide();
  await expect(apply(f, [candidate(f.source), candidate(f.consumer)])).rejects.toMatchObject({
    code: 'CONDITION_FAILED',
  });
  expect(await apply(f, [candidate(f.source)])).toMatchObject({
    verifiedArtifactIds: [f.consumer.logicalKey],
  });
  expect(await readDocument(f, f.consumer)).toMatchObject({
    revision: 1,
    verifiedBy: 'quorum',
    staleSince: null,
  });
});

it('protects section structure on both source and downstream updates', async () => {
  const base = await humanArtifactScope(platform);
  for (const id of ['source', 'consumer'])
    await platform.knowledge.createArtifact(
      base.scope,
      artifact(id, id + '-stage', '## First\nA\n## Second\nB\n'),
    );
  const f = await pending(base);
  await f.review();
  await f.decide();
  await expect(apply(f, [candidate(f.source, 'Flattened')])).rejects.toMatchObject({
    code: 'INVALID_QUORUM_REWRITE',
  });
  expect((await f.read()).state).toBe('APPLYING');
  const result = await apply(f, [
    candidate(f.source, '## First\nRevised\n## Second\nB\n'),
    candidate(f.consumer, 'Flattened'),
  ]);
  expect(result.failedArtifactIds).toEqual([
    { artifactId: f.consumer.logicalKey, reason: 'structure_changed' },
  ]);
  expect((await readDocument(f, f.consumer)).staleSince).toBeTruthy();
});

it('rejects late application after a reviewed document is replaced', async () => {
  const f = await pending();
  await f.review();
  await f.decide();
  await platform.knowledge.createArtifact(
    f.scope,
    artifact('consumer', 'consumer-stage', 'Another stage wrote this.'),
  );
  await expect(apply(f, [candidate(f.source), candidate(f.consumer)])).rejects.toMatchObject({
    code: 'CONDITION_FAILED',
  });
  expect((await readDocument(f, f.source)).revision).toBe(1);
  expect((await f.close('APPLYING')).state).toBe('FAILED');
});

it('rolls back revisions, projections, steering and events on a failed final audit write', async () => {
  const f = await pending();
  await f.review();
  const decision = await f.decide();
  const rewrites = [candidate(f.source, '## Timeline\nUpdated.'), candidate(f.consumer)];
  const failing = createPostgresArtifactRepository(
    {
      connect: async () => {
        const client = await pool.connect();
        return {
          query: (sql, args) =>
            args?.[2]?.eventType === 'v2.quorum_edit.succeeded'
              ? Promise.reject(new Error('Audit unavailable'))
              : client.query(sql, args),
          release: (discard) => client.release(discard),
        };
      },
    },
    { binding: platform.binding },
  );
  await expect(failing.quorumActivities.applyQuorumEdit({ ...f.input, rewrites })).rejects.toThrow(
    'Audit unavailable',
  );
  expect(await f.read()).toEqual(decision);
  expect(await readDocument(f, f.source, 2)).toBeNull();
  expect(await readDocument(f, f.consumer, 2)).toBeNull();
  const records = await platform.execution.getExecutionRecords(f.scope.intentId);
  expect(records.steering).toHaveLength(0);
  expect(records.events).toHaveLength(3);
  const projections = () =>
    pool.query(
      'SELECT source_revision FROM artifact_derivations WHERE project_id=$1 AND intent_id=$2',
      [f.scope.projectId, f.scope.intentId],
    );
  expect((await projections()).rowCount).toBe(0);
  await apply(f, rewrites);
  expect((await projections()).rows).toMatchObject([
    { source_revision: 2 },
    { source_revision: 2 },
  ]);
});

it('rechecks the deciding member before committing a delayed application', async () => {
  const f = await pending();
  await f.review();
  const change = async (role) =>
    platform.membership.change({
      spaceId: f.scope.projectId,
      userId: f.viewer.userId,
      actorId: f.actor.userId,
      role,
      action: 'role-changed',
      before: await platform.membership.get(f.scope.projectId, f.viewer.userId),
    });
  await change('member');
  await f.decide({ actor: f.viewer });
  await change('viewer');
  await expect(work(f, 'APPLYING')).rejects.toMatchObject({ code: 'SPACE_FORBIDDEN' });
  await expect(apply(f, [candidate(f.source)])).rejects.toMatchObject({ code: 'SPACE_FORBIDDEN' });
  expect((await readDocument(f, f.source)).revision).toBe(1);
  await f.close('APPLYING');
});

it('checks pinned decision permissions for every approved downstream document', async () => {
  const f = await pending();
  await f.review();
  const spaceId = f.scope.projectId;
  const executionId = f.scope.intentId;
  await platform.membership.setStageRoleOverride({
    spaceId,
    actorId: f.actor.userId,
    override: true,
  });
  await platform.membership.change({
    spaceId,
    userId: f.viewer.userId,
    actorId: f.actor.userId,
    role: 'member',
    action: 'role-changed',
    before: await platform.membership.get(spaceId, f.viewer.userId),
  });
  const placements = ['source', 'consumer'].map((stageId) => ({
    stageId,
    permissions: {
      decisionMakerRoles: [stageId === 'source' ? 'developer' : 'product-owner'],
      contributorRoles: [],
    },
  }));
  for (const { stageId } of placements)
    await platform.execution.putStage({
      executionId,
      stageId,
      stageInstanceId: stageId + '-stage',
      state: 'SUCCEEDED',
    });
  const workflow = { placements, cedarPolicies: generateStagePolicies(placements) };
  const roles = {
    members: async (id, { db, lock }) => {
      expect(id).toBe(spaceId);
      expect(db).toBeTruthy();
      expect(lock).toBe(true);
      return [
        { userId: f.actor.userId, membershipRole: 'owner', effectiveRoles: ['product-owner'] },
        { userId: f.viewer.userId, membershipRole: 'member', effectiveRoles: ['developer'] },
      ];
    },
  };
  const repo = createPostgresArtifactRepository(pool, {
    binding: platform.binding,
    library: { loadLibrary: async () => ({ workflow }) },
    roles,
  });
  const decide = (approvedArtifactIds) =>
    repo.decideQuorumEdit(f.scope, {
      actor: f.viewer,
      editId: f.edit.editId,
      decision: 'approve',
      approvedArtifactIds,
    });
  await expect(decide([f.consumer.logicalKey])).rejects.toMatchObject({
    code: 'STAGE_PERMISSION_DENIED',
  });
  expect((await f.read()).state).toBe('AWAITING_APPROVAL');
  expect(await signals(f)).toHaveLength(0);
  expect(await decide([])).toMatchObject({ state: 'APPLYING', approvedArtifactIds: [] });
});

it.each([
  ['the reviewed lane', 'api', 0, false],
  ['a later wave', 'web', 0, true],
  ['another section', 'api', 1, true],
])(
  'binds batch approval to document revisions in scope when Quorum changes %s',
  async (_, unitSlug, sectionIndex, valid) => {
    const f = await humanArtifactScope(platform);
    const executionId = f.scope.intentId;
    const orchestratorRunId = 'review-run';
    await platform.execution.updateExecution({ executionId, status: 'RUNNING', orchestratorRunId });
    const source = await platform.knowledge.createArtifact(f.scope, {
      ...artifact('lane', 'design'),
      provenance: { stageInstanceId: 'design', unitSlug, sectionIndex },
    });
    const units = [{ slug: 'api' }, { slug: 'web', dependsOn: ['api'] }];
    const batches = [['api'], ['web']];
    const unitPlan = await platform.execution.putUnitPlan({ executionId, units, batches });
    await platform.execution.syncUnitRows({ executionId, units, batches, sectionIndexes: [0] });
    await platform.execution.updateUnitState({
      executionId,
      sectionIndex: 0,
      slug: 'api',
      state: 'MERGED',
    });
    const task = {
      ...f.scope,
      executionId,
      orchestratorRunId,
      sectionIndex: 0,
      humanTaskId: 'batch',
    };
    await platform.controllerActivities.openEngineGate({
      ...task,
      kind: 'approval',
      batch: { batchIndex: 0, unitPlan },
    });
    const edit = await pending({ ...f, source });
    await edit.review();
    await edit.decide();
    await platform.controllerActivities.applyQuorumEdit({
      ...edit.input,
      rewrites: [{ artifactId: source.logicalKey, content: '# Revised design' }],
    });
    const answer = (decision) =>
      platform.execution.answerHumanTask({
        executionId,
        humanTaskId: task.humanTaskId,
        answeredBy: f.actor.userId,
        status: 'answered',
        answer: decision,
      });
    expect(Boolean(await answer('approve'))).toBe(valid);
    if (!valid) expect(await answer('request-changes')).toBeTruthy();
    const { gate } = await platform.controllerActivities.resumeHumanTask(task);
    expect(gate.answer).toBe(valid ? 'approve' : 'request-changes');
  },
);

it('prepares bounded planning context and only approved rewrite inputs for the captured run', async () => {
  const base = await humanArtifactScope(platform);
  const companion = await platform.knowledge.createArtifact(
    base.scope,
    artifact('release', 'release-stage', 'Private downstream text'),
  );
  await platform.knowledge.linkArtifacts(base.scope, {
    sourceId: companion.logicalKey,
    targetId: base.source.logicalKey,
    relation: 'CONSUMES',
    provenance: { test: true },
  });
  await platform.knowledge.createArtifact(
    base.scope,
    artifact('other', 'other-stage', 'Out of scope'),
  );
  await platform.knowledge.createArtifact(
    base.scope,
    artifact('consumer', 'consumer-stage', 'a'.repeat(6500) + 'tail'),
  );
  const f = await pending(base);
  expect(platform.execution.readQuorumWork).toBeUndefined();
  expect(platform.knowledge.readQuorumWork).toBeUndefined();
  await expect(work(f, 'PLANNING', { runId: randomUUID() })).rejects.toMatchObject({
    code: 'CONDITION_FAILED',
  });
  await expect(work(f, 'PLANNING', { artifactId: companion.id })).rejects.toMatchObject({
    code: 'UNSUPPORTED_FIELD',
  });
  expect(await work(f, 'APPLYING')).toBeNull();
  const plan = await work(f, 'PLANNING');
  expect(plan.artifact).toEqual({
    id: f.source.logicalKey,
    artifact_type: 'plan',
    title: 'source',
    content: '# Original\n',
  });
  expect(plan.downstream).toHaveLength(2);
  expect(JSON.stringify(plan)).not.toContain('Out of scope');
  expect(JSON.stringify(plan)).not.toContain('tail');
  expect(JSON.stringify(plan)).not.toContain(f.input.runId);
  await f.review();
  expect(await work(f, 'PLANNING')).toBeNull();
  await f.decide({ approvedArtifactIds: [f.consumer.logicalKey] });
  const application = await work(f, 'APPLYING');
  expect(application.updates).toHaveLength(1);
  expect(application.updates[0].artifact.content).toMatch(/tail$/);
  expect(JSON.stringify(application)).not.toContain('Private downstream text');
  expect(application.updates[0].item).toMatchObject({
    artifactId: f.consumer.logicalKey,
    action: 'update',
  });
  await apply(f, [candidate(f.source), candidate(f.consumer)]);
  expect(await work(f, 'APPLYING')).toBeNull();
});

it('refuses to prepare work on a changed document or on behalf of a revoked requester', async () => {
  const f = await pending();
  await platform.knowledge.createArtifact(
    f.scope,
    artifact('consumer', 'consumer-stage', 'Replaced'),
  );
  await expect(work(f, 'PLANNING')).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
  await f.close('PLANNING');
  const spaceId = f.scope.projectId;
  const change = async (role) =>
    platform.membership.change({
      spaceId,
      userId: f.viewer.userId,
      actorId: f.actor.userId,
      action: 'role-changed',
      role,
      before: await platform.membership.get(spaceId, f.viewer.userId),
    });
  await change('member');
  await request(f, f.viewer);
  const [signal] = await signals(f);
  await change('viewer');
  await expect(work({ input: signal.payload }, 'PLANNING')).rejects.toMatchObject({
    code: 'SPACE_FORBIDDEN',
  });
});

it('never supplies a truncated document for a whole-document rewrite', async () => {
  const base = await humanArtifactScope(platform);
  for (const id of ['source', 'consumer'])
    await platform.knowledge.createArtifact(
      base.scope,
      artifact(id, id + '-stage', 'x'.repeat(48 * 1024) + 'tail'),
    );
  const f = await pending(base);
  const planning = await work(f, 'PLANNING');
  expect(planning.artifact.content).toHaveLength(24 * 1024);
  expect(planning.downstream[0].content).toHaveLength(6 * 1024);
  await f.review();
  await f.decide();
  const applying = await work(f, 'APPLYING');
  expect(applying.artifact.content).toBeNull();
  expect(applying.updates[0].artifact.content).toBeNull();
});

function atTime(instant) {
  return createPostgresArtifactRepository(pool, {
    binding: platform.binding,
    clock: () => new Date(instant).toISOString(),
  });
}

it.each([
  ['PLANNING', 1, 'FAILED', 'plan_timeout'],
  ['AWAITING_APPROVAL', 72, 'CANCELLED', 'decision_timeout'],
  ['APPLYING', 4, 'FAILED', 'apply_timeout'],
])(
  'recovers an abandoned %s phase exactly at its persisted deadline',
  async (phase, hours, state, failureReason) => {
    const f = await pending();
    if (phase !== 'PLANNING') await f.review();
    if (phase === 'APPLYING') await f.decide();
    const start = Date.parse((await f.read()).updatedAt);
    const due = start + hours * 3600_000;
    const early = atTime(due - 1).quorumActivities;
    expect(await early.checkQuorumDeadline(f.input)).toMatchObject({
      state: phase,
      deadlineAt: new Date(due).toISOString(),
    });
    const late = atTime(due);
    const actions = late.quorumActivities;
    if (phase === 'PLANNING')
      await expect(
        actions.recordQuorumPlan({ ...f.input, plan: planFor(f) }),
      ).rejects.toMatchObject({ code: 'QUORUM_DEADLINE_PASSED' });
    if (phase === 'AWAITING_APPROVAL')
      await expect(
        late.decideQuorumEdit(f.scope, {
          actor: f.actor,
          editId: f.edit.editId,
          decision: 'approve',
        }),
      ).rejects.toMatchObject({ code: 'QUORUM_DEADLINE_PASSED' });
    if (phase === 'APPLYING')
      await expect(
        actions.applyQuorumEdit({ ...f.input, rewrites: [candidate(f.source)] }),
      ).rejects.toMatchObject({ code: 'QUORUM_DEADLINE_PASSED' });
    const checks = await Promise.all([
      actions.checkQuorumDeadline(f.input),
      actions.checkQuorumDeadline(f.input),
    ]);
    expect(checks.map((c) => c.expired).toSorted()).toEqual([false, true]);
    expect(await f.read()).toMatchObject({ state, failureReason });
    expect((await readDocument(f, f.source)).revision).toBe(1);
    expect(
      (await platform.execution.listEvents(f.scope.intentId)).filter((row) =>
        ['v2.quorum_edit.failed', 'v2.quorum_edit.cancelled'].includes(row.eventType),
      ),
    ).toHaveLength(1);
    expect((await request(f)).state).toBe('PLANNING');
    expect((await actions.checkQuorumDeadline(f.input)).state).toBe(state);
  },
);

it('a delayed planning timer observes the full decision window after the phase changes', async () => {
  const f = await pending();
  const start = Date.parse(f.edit.createdAt);
  const planned = await atTime(start + 3500_000).quorumActivities.recordQuorumPlan({
    ...f.input,
    plan: planFor(f),
  });
  const check = await atTime(start + 3600_000).quorumActivities.checkQuorumDeadline(f.input);
  expect(check).toMatchObject({
    state: 'AWAITING_APPROVAL',
    expired: false,
    deadlineAt: new Date(Date.parse(planned.updatedAt) + 72 * 3600_000).toISOString(),
  });
});

it('recovers missed timers across restarts and releases a parked gate only on the owning host', async () => {
  const f = await humanArtifactScope(platform);
  const executionId = f.scope.intentId;
  const orchestratorRunId = 'parked-for-review';
  await platform.execution.updateExecution({ executionId, orchestratorRunId, status: 'RUNNING' });
  const task = { ...f.scope, executionId, orchestratorRunId, humanTaskId: 'approval' };
  await platform.controllerActivities.openEngineGate({ ...task, kind: 'approval' });
  const edit = await pending(f);
  const plan = await edit.review();
  const answer = () =>
    platform.execution.answerHumanTask({
      executionId,
      humanTaskId: task.humanTaskId,
      status: 'approved',
      answeredBy: f.actor.userId,
    });
  await expect(answer()).rejects.toMatchObject({ code: 'quorum_edit_active' });
  const due = Date.parse(plan.updatedAt) + 72 * 3600_000;
  const options = { projectId: f.scope.projectId, limit: 1 };
  const otherHost = createPostgresArtifactRepository(pool, {
    binding: { ...platform.binding, workflowVersion: 'another-host' },
    clock: () => new Date(due).toISOString(),
  }).quorumActivities;
  expect(await otherHost.expireDueQuorumEdits(options)).toEqual({ checked: 0, expired: 0 });
  expect(await atTime(due - 1).quorumActivities.expireDueQuorumEdits(options)).toEqual({
    checked: 0,
    expired: 0,
  });
  const recover = () => atTime(due).quorumActivities.expireDueQuorumEdits(options);
  const results = await Promise.all([recover(), recover()]);
  expect(results.reduce((count, row) => count + row.expired, 0)).toBe(1);
  expect(await recover()).toEqual({ checked: 0, expired: 0 });
  expect(await edit.read()).toMatchObject({
    state: 'CANCELLED',
    failureReason: 'decision_timeout',
  });
  expect((await platform.execution.getExecution(executionId)).status).toBe('WAITING');
  expect((await answer()).status).toBe('approved');
  await platform.controllerActivities.resumeHumanTask(task);
  expect((await platform.execution.getExecution(executionId)).status).toBe('RUNNING');
});

it('rejoins the requested edit in the outbox, model and approval without publishing its parent', async ({
  onTestFinished,
}) => {
  const c = await localCollector(onTestFinished);
  const api = c.host('api');
  const model = c.host('model');
  const f = await api.run('api.request', () => pending());
  expect(f.signal.traceparent).toMatch(/^00-/);
  const plan = await model.run('quorum.model', f.review);
  const decision = await api.run('api.request', () => f.decide());
  const { intentId } = f.scope;
  const records = await platform.execution.getExecutionRecords(intentId);
  const edits = await platform.execution.listQuorumEdits(intentId);
  expect(JSON.stringify([f.input, f.edit, plan, decision, edits, records])).not.toContain(
    'traceparent',
  );
  await c.shutdown();
  const spans = c.spans();
  expect(spans).toHaveLength(3);
  const rootSpan = spans.find((s) => !s.parentSpanId);
  expect(f.signal.traceparent).toBe(['00', rootSpan.traceId, rootSpan.spanId, '01'].join('-'));
  expect(
    spans.filter((s) => s.traceId === rootSpan.traceId && s.parentSpanId === rootSpan.spanId),
  ).toHaveLength(2);
});
