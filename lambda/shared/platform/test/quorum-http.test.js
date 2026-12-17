import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createAzureApi } from '../../../azure-api/http.js';
import { createDatabase } from '../postgres/database.js';
import { createPostgresPlatform } from '../postgres/index.js';
import { deliverWorkflowSignals } from '../workflow-signals.js';
import { humanArtifactScope } from './artifact-fixture.js';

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

async function client(signal) {
  const f = await humanArtifactScope(platform);
  const { intentId, projectId } = f.scope;
  const identity = {
    validateAccessToken: async (token) =>
      token === 'editor'
        ? f.actor
        : token === 'viewer'
          ? f.viewer
          : { userId: randomUUID(), groups: ['platform-admin'] },
  };
  const log = { warn: vi.fn(), error: vi.fn() };
  const origin = 'https://test.example.invalid';
  const handle = createAzureApi({
    platform: { ...platform, identity },
    workflow: signal ? { signal } : undefined,
    origin,
    log,
  });
  const post = async (path, input, token = 'editor') => {
    const res = await handle(
      new Request(origin + '/api/projects/' + projectId + '/intents/' + intentId + '/' + path, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { authorization: 'Bearer ' + token } : {}),
        },
        body: JSON.stringify(input),
      }),
    );
    return { status: res.status, body: JSON.parse(res.body) };
  };
  const start = (body = { changeDescription: 'Change timing' }, token) =>
    post('artifacts/' + encodeURIComponent(f.source.logicalKey) + '/quorum-edit', body, token);
  const decide = (editId, body, token) => post('quorum-edits/' + editId + '/decision', body, token);
  return { ...f, start, decide, log, post };
}

it('leaves Quorum unavailable without a workflow listener and creates no blocking session', async () => {
  const f = await client();
  expect((await f.start()).status).toBe(501);
  expect(await platform.execution.listQuorumEdits(f.scope.intentId)).toEqual([]);
});

it('sends only scoped identifiers to a local planning and application listener', async () => {
  const signal = vi.fn(async ({ name, payload }) => {
    const actions = platform.controllerActivities;
    const edit = await actions.readQuorumEdit(payload);
    if (name === 'quorum-edit-requested') {
      await actions.recordQuorumPlan({ ...payload, plan: { items: [] } });
    } else if (edit.state === 'APPLYING') {
      await actions.applyQuorumEdit({
        ...payload,
        rewrites: [{ artifactId: edit.artifactId, content: '# Updated' }],
      });
    }
    return { accepted: true };
  });
  const f = await client(signal);
  expect((await f.start(undefined, null)).status).toBe(401);
  for (const token of ['viewer', 'admin'])
    expect((await f.start(undefined, token)).status).toBe(403);
  expect((await f.start({ changeDescription: 'fake', requestedBy: 'someone' })).status).toBe(400);
  expect(signal).not.toHaveBeenCalled();
  const { status, body } = await f.start();
  expect(status).toBe(202);
  expect(body).toMatchObject({
    state: 'PLANNING',
    requestedBy: f.actor.userId,
    artifactId: f.source.logicalKey,
  });
  for (const key of ['workflowRunId', 'callbackId', 'intentRunId', 'snapshotHash'])
    expect(body).not.toHaveProperty(key);
  expect((await f.decide(body.editId, { decision: 'approve' }, 'viewer')).status).toBe(403);
  expect((await f.decide(body.editId, { decision: 'approve', decidedBy: 'somebody' })).status).toBe(
    400,
  );
  const result = await f.decide(body.editId, { decision: 'approve', approvedArtifactIds: [] });
  expect(result).toMatchObject({
    status: 200,
    body: { state: 'APPLYING', decidedBy: f.actor.userId },
  });
  expect((await f.decide(body.editId, { decision: 'approve' })).status).toBe(409);
  expect(signal.mock.calls.map(([message]) => message.name)).toEqual([
    'quorum-edit-requested',
    'quorum-edit-decided',
  ]);
  const { payload } = signal.mock.calls[0][0];
  expect(payload).toEqual({ ...f.scope, editId: body.editId, runId: expect.any(String) });
  expect(signal.mock.calls[1][0].payload).toEqual(payload);
  expect((await platform.controllerActivities.readQuorumEdit(payload)).state).toBe('SUCCEEDED');
  expect(f.log.warn).not.toHaveBeenCalled();
});

it('keeps a committed request recoverable when immediate delivery fails', async () => {
  const first = vi.fn(async () => {
    throw new Error('transport unavailable');
  });
  const f = await client(first);
  const response = await f.start();
  expect(response.status).toBe(202);
  expect(f.log.warn).toHaveBeenCalledOnce();
  const executionId = f.scope.intentId;
  await pool.query(
    "UPDATE workflow_outbox SET lease_until=now()-interval '1 second' WHERE execution_id=$1",
    [executionId],
  );
  const signal = vi.fn(async () => ({ accepted: true }));
  expect(
    await deliverWorkflowSignals({ outbox: platform.outbox, executionId, workflow: { signal } }),
  ).toEqual({ delivered: 1 });
  expect(signal.mock.calls).toEqual(first.mock.calls);
  expect(await platform.execution.listQuorumEdits(executionId)).toHaveLength(1);
});
