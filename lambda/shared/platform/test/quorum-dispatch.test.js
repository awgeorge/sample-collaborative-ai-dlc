import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { quorumDispatchKey } from '../quorum-signals.js';
import { createDatabase } from '../postgres/database.js';
import { createPostgresPlatform } from '../postgres/index.js';
import { createCopilotAuthorizationRepository } from '../postgres/copilot-authorizations.js';
import { humanArtifactScope } from './artifact-fixture.js';

let pool, accounts;
beforeAll(() => {
  pool = createDatabase({
    provider: 'local',
    connectionString: process.env.PLATFORM_TEST_DATABASE,
  });
  accounts = createCopilotAuthorizationRepository(pool);
});
afterAll(async () => pool?.end());

const profile = { oauthClientId: 'user-consent', route: 'original' };
const model = {
  agentCli: 'copilot',
  cliModels: { copilot: 'legacy' },
  tierModels: { quorum: { copilot: 'pinned' } },
};
async function scene(selection = model) {
  let now = Date.now();
  const binding = {
    provider: 'local',
    adapterVersion: 1,
    schemaVersion: 1,
    workflowHost: 'test-host',
    workflowVersion: randomUUID(),
    runtimeProfile: 'simulated',
  };
  const open = (quorum = profile) =>
    createPostgresPlatform({
      provider: 'local',
      pool,
      binding,
      quorum,
      clock: () => new Date(now).toISOString(),
    });
  const platform = await open();
  const f = await humanArtifactScope(platform, selection);
  const connect = async (actor = f.actor, overrides = {}) =>
    accounts.connect({
      userId: actor.userId,
      expectedRevision: (await accounts.get(actor.userId))?.revision ?? 0,
      connection: {
        status: 'connected',
        oauthClientId: profile.oauthClientId,
        githubUserId: 'gh-' + actor.userId,
        connectionId: randomUUID(),
        secretReference: { name: 'fixture', version: randomUUID() },
        ...overrides,
      },
    });
  const request = () =>
    platform.knowledge.requestQuorumEdit(f.scope, {
      actor: f.actor,
      artifactId: f.source.logicalKey,
      changeDescription: 'Adjust timing',
    });
  const claim = (host = platform) =>
    host.outbox.claim({ executionId: f.scope.intentId, quorumOnly: true });
  const decide = (actor, editId, decision = 'approve') =>
    platform.knowledge.decideQuorumEdit(f.scope, { actor, editId, decision });
  return {
    ...f,
    platform,
    open,
    connect,
    request,
    claim,
    decide,
    actions: platform.controllerActivities,
    advance: (ms) => {
      now += ms;
    },
  };
}

it.each([
  {},
  { ...model, agentCli: 'other' },
  { agentCli: 'copilot', cliModels: { copilot: 'auto' } },
])(
  'requires an explicit captured Copilot model before recording a request %j',
  async (selection) => {
    const f = await scene(selection);
    await f.connect();
    await expect(f.request()).rejects.toMatchObject({ code: 'QUORUM_MODEL_REQUIRED' });
    expect(await f.claim()).toEqual([]);
  },
);

it('rejects missing, expired and foreign consent without creating a blocking edit', async () => {
  const f = await scene();
  await expect(f.request()).rejects.toMatchObject({ code: 'COPILOT_RECONNECT_REQUIRED' });
  for (const invalid of [{ expiresAt: 1 }, { oauthClientId: 'other-app' }]) {
    await f.connect(f.actor, invalid);
    await expect(f.request()).rejects.toMatchObject({ code: 'COPILOT_RECONNECT_REQUIRED' });
  }
  expect(await f.platform.execution.listQuorumEdits(f.scope.intentId)).toEqual([]);
  expect(await f.claim()).toEqual([]);
});

it('allows same-account rotation but fences reconnection during plan generation', async () => {
  const f = await scene();
  const original = await f.connect();
  const edit = await f.request();
  expect(JSON.stringify(edit)).not.toMatch(/dispatch|secretReference|githubUserId/);
  const [{ payload }] = await f.claim();
  await f.connect();
  expect(await f.actions.readQuorumWork({ ...payload, phase: 'PLANNING' })).toMatchObject({
    requestedCli: model.agentCli,
    cliModels: model.cliModels,
    tierModels: model.tierModels,
  });
  await accounts.revoke({ userId: f.actor.userId, expectedRevision: original.revision + 1 });
  await f.connect();
  await expect(
    f.actions.recordQuorumPlan({ ...payload, plan: { items: [] } }),
  ).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
  expect((await f.actions.readQuorumEdit(payload)).state).toBe('PLANNING');
});

it('checks the approver independently and still permits a rejection without model consent', async () => {
  const f = await scene();
  await f.connect();
  await f.request();
  const [{ payload }] = await f.claim();
  await f.actions.recordQuorumPlan({ ...payload, plan: { items: [] } });
  await f.platform.membership.change({
    spaceId: f.scope.projectId,
    userId: f.viewer.userId,
    actorId: f.actor.userId,
    role: 'member',
    action: 'role-changed',
    before: await f.platform.membership.get(f.scope.projectId, f.viewer.userId),
  });
  await expect(f.decide(f.viewer, payload.editId)).rejects.toMatchObject({
    code: 'COPILOT_RECONNECT_REQUIRED',
  });
  expect(await f.claim()).toEqual([]);
  expect(await f.decide(f.viewer, payload.editId, 'reject')).toMatchObject({ state: 'REJECTED' });
});

it('isolates queued work, activities and recovery by the captured route', async () => {
  const f = await scene();
  const other = await f.open({ ...profile, route: 'new-hub' });
  await f.connect();
  await f.request();
  expect(await f.claim(other)).toEqual([]);
  const [{ payload }] = await f.claim();
  await expect(other.controllerActivities.readQuorumEdit(payload)).rejects.toMatchObject({
    code: 'CONDITION_FAILED',
  });
  f.advance(3600_000);
  expect(await other.controllerActivities.expireDueQuorumEdits()).toEqual({
    checked: 0,
    expired: 0,
  });
  expect(await f.actions.expireDueQuorumEdits()).toEqual({ checked: 1, expired: 1 });
});

async function pending() {
  const f = await scene();
  await f.connect();
  await f.request();
  const [{ payload: scope }] = await f.claim();
  const input = {
    scope,
    phase: 'PLANNING',
    artifactId: f.source.logicalKey,
    attempt: 1,
    prompt: 'Private document',
    model: 'pinned',
  };
  const request = { ...input, idempotencyKey: quorumDispatchKey(input) };
  const receipts = async () =>
    (await pool.query('SELECT * FROM quorum_dispatches WHERE execution_id=$1', [scope.intentId]))
      .rows;
  return { ...f, request, receipts, scope };
}

it('serializes reservations and starts across hosts, then reuses the result until publication', async () => {
  const f = await pending();
  const other = (await f.open()).controllerActivities;
  const claims = await Promise.allSettled(
    [f.actions, other].map((a) => a.reserveQuorumDispatch(f.request, 10000)),
  );
  expect(claims.filter((c) => c.status === 'fulfilled')).toHaveLength(1);
  const { grant } = claims.find((c) => c.status === 'fulfilled').value;
  const receipt = JSON.stringify(await f.receipts());
  for (const field of [grant.prompt, grant.claimId, 'secretReference'])
    expect(receipt).not.toContain(field);
  const auth = await other.authorizeQuorumInvocation(grant);
  expect(auth.binding).toMatchObject({ userId: f.actor.userId, provider: 'copilot' });
  expect(auth.binding).not.toHaveProperty('secretReference');
  const starts = await Promise.allSettled(
    [other, f.actions].map((a) => a.startQuorumInvocation(grant)),
  );
  expect(starts.filter((s) => s.status === 'fulfilled')).toHaveLength(1);
  const result = { ok: true, text: '{"items":[]}' };
  await other.finishQuorumInvocation(grant, { ...result, debug: 'private' });
  await expect(other.finishQuorumInvocation(grant, { ok: false })).rejects.toThrow();
  expect(await f.actions.readQuorumResult(f.request)).toEqual(result);
  expect(
    await (await f.open()).controllerActivities.reserveQuorumDispatch(f.request, 5000),
  ).toEqual({ result });
  await expect(
    other.reserveQuorumDispatch({ ...f.request, prompt: 'different' }, 5000),
  ).rejects.toThrow();
  await f.actions.recordQuorumPlan({ ...f.scope, plan: JSON.parse(result.text) });
  expect(await f.receipts()).toEqual([]);
  await expect(other.readQuorumResult(f.request)).rejects.toThrow();
});

it('reclaims only unused grants and never repeats an ambiguous model attempt', async () => {
  const f = await pending();
  const reserve = () => f.actions.reserveQuorumDispatch(f.request, 1000);
  const { grant: old } = await reserve();
  f.advance(1000);
  const { grant } = await reserve();
  expect(grant.claimId).not.toBe(old.claimId);
  await expect(f.actions.authorizeQuorumInvocation(old)).rejects.toThrow();
  await f.actions.startQuorumInvocation(grant);
  f.advance(1000);
  await expect(
    f.actions.finishQuorumInvocation(grant, { ok: true, text: 'late' }),
  ).rejects.toThrow();
  expect(await reserve()).toEqual({ result: { ok: false } });
  f.advance(3600_000);
  await f.actions.checkQuorumDeadline(f.scope);
  expect(await f.receipts()).toEqual([]);
});

it('binds the grant to its prompt, model, phase, attempt, document and current account', async () => {
  const f = await pending();
  const { grant } = await f.actions.reserveQuorumDispatch(f.request, 10000);
  for (const override of [
    { prompt: 'other' },
    { model: 'other' },
    { phase: 'APPLYING' },
    { attempt: 2 },
    { artifactId: f.consumer.logicalKey },
    { idempotencyKey: randomUUID() },
    { claimId: randomUUID() },
    { userId: f.viewer.userId },
  ])
    await expect(f.actions.authorizeQuorumInvocation({ ...grant, ...override })).rejects.toThrow();
  await f.connect(f.actor, { githubUserId: 'changed' });
  await expect(f.actions.startQuorumInvocation(grant)).rejects.toThrow();
  expect((await f.receipts())[0].started).toBe(false);
});
