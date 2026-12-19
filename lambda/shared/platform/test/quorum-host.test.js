import { localCollector } from './telemetry-fixture.js';
import { randomUUID } from 'node:crypto';
import { app } from '@azure/functions';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { azureQuorumConfiguration, quorumTaskHub } from '../../../azure-api/config.js';
import {
  registerQuorumModelHost,
  startQuorumModelHost,
} from '../../../azure-broker/quorum-host.js';
import { registerPlatformApi } from '../../../azure-api/functions.js';
import { createDatabase } from '../postgres/database.js';
import { createPostgresPlatform } from '../postgres/index.js';
import { humanArtifactScope } from './artifact-fixture.js';

let pool;
beforeAll(() => {
  pool = createDatabase({
    provider: 'local',
    connectionString: process.env.PLATFORM_TEST_DATABASE,
  });
});
afterEach(() => vi.restoreAllMocks());
afterAll(async () => pool?.end());

const hour = 3600_000;
async function host(oneShot, taskHub, telemetry) {
  let now = Date.parse('2026-01-01T00:00:00Z');
  const platform = await createPostgresPlatform({
    pool,
    provider: 'local',
    clock: () => new Date(now).toISOString(),
    binding: {
      provider: 'local',
      adapterVersion: 1,
      schemaVersion: 1,
      workflowHost: 'contract-test',
      workflowVersion: randomUUID(),
      runtimeProfile: 'no-inference',
    },
  });
  const f = await humanArtifactScope(platform);
  const { projectId, intentId } = f.scope;
  const origin = 'https://test.example.invalid';
  const functions = {};
  for (const kind of ['generic', 'http', 'timer'])
    vi.spyOn(app, kind).mockImplementation((name, options) => {
      functions[name] = options;
    });
  const client = {
    getStatus: vi.fn().mockResolvedValue(null),
    startNew: vi.fn(async (_name, { instanceId }) => instanceId),
    raiseEvent: vi.fn(),
  };
  const getClient = vi.fn(() => client);
  const identity = { validateAccessToken: async () => f.actor };
  registerPlatformApi({
    platform: { ...platform, identity },
    origin,
    oneShot,
    taskHub,
    getClient,
    telemetry,
  });

  const post = async (path, body) => {
    const request = new Request(
      origin + '/api/projects/' + projectId + '/intents/' + intentId + '/' + path,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', authorization: 'Bearer local' },
        body: JSON.stringify(body),
      },
    );
    const res = await functions['platform-api'].handler(request, { invocationId: 'http' });
    return { status: res.status, body: JSON.parse(res.body) };
  };
  return {
    ...f,
    platform,
    functions,
    client,
    getClient,
    start: () =>
      post('artifacts/' + encodeURIComponent(f.source.logicalKey) + '/quorum-edit', {
        changeDescription: 'Private change',
      }),
    decide: (id, decision) => post('quorum-edits/' + id + '/decision', { decision }),
    relay: () => functions['quorum-signals'].handler({}, { invocationId: 'relay' }),
    sweep: () => functions['quorum-deadlines'].handler({ isPastDue: true }),
    check: (input) => functions['quorum-check-v1'].handler(input),
    work: (scope, phase) => functions['quorum-work-v1'].handler({ scope, phase }),
    advance: (ms) => {
      now += ms;
    },
    release: () =>
      pool.query(
        "UPDATE workflow_outbox SET lease_until=now()-interval '1 second' WHERE execution_id=$1 AND delivered_at IS NULL",
        [intentId],
      ),
  };
}

it('leaves the default API free of Durable bindings, timers and blocked edits', async () => {
  const f = await host();
  expect(Object.keys(f.functions)).toEqual(['platform-api']);
  expect(f.functions['platform-api'].extraInputs).toBeUndefined();
  expect((await f.start()).status).toBe(501);
  expect(f.getClient).not.toHaveBeenCalled();
  expect(await f.platform.execution.listQuorumEdits(f.scope.intentId)).toEqual([]);
});

it('recovers lost start and decision receipts and applies the approved document once', async () => {
  const oneShot = vi
    .fn()
    .mockResolvedValueOnce({ ok: true, text: '{"items":[]}' })
    .mockResolvedValueOnce({ ok: true, text: '# Revised' });
  const f = await host(oneShot);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  for (const name of ['platform-api', 'quorum-signals'])
    expect(f.functions[name].extraInputs).toMatchObject([{ type: 'durableClient' }]);
  expect(f.functions['quorum-signals']).toMatchObject({
    schedule: '*/15 * * * * *',
    useMonitor: true,
    runOnStartup: false,
  });
  expect(f.functions['quorum-deadlines']).toMatchObject({
    schedule: '0 * * * * *',
    useMonitor: true,
    runOnStartup: false,
  });
  f.client.startNew.mockRejectedValueOnce(new Error('private transport error'));
  const { status, body } = await f.start();
  expect(status).toBe(202);
  const [name, { instanceId, input }] = f.client.startNew.mock.calls[0];
  expect(name).toBe('quorum-edit-v1');
  expect(input).toEqual({ ...f.scope, editId: body.editId, runId: expect.any(String) });
  expect(await f.relay()).toEqual({ delivered: 0 });
  await f.release();
  f.client.getStatus.mockResolvedValue({ instanceId, input, name, runtimeStatus: 'Running' });
  expect(await f.relay()).toEqual({ delivered: 1 });
  expect(f.client.startNew).toHaveBeenCalledOnce();
  expect(f.getClient).toHaveBeenCalledWith({ invocationId: 'relay' });
  expect(oneShot).not.toHaveBeenCalled();

  f.advance(hour / 2);
  expect(await f.check(input)).toEqual({
    state: 'PLANNING',
    deadlineAt: '2026-01-01T01:00:00.000Z',
  });
  await f.work(input, 'PLANNING');
  expect(await f.check(input)).toEqual({
    state: 'AWAITING_APPROVAL',
    deadlineAt: '2026-01-04T00:30:00.000Z',
  });
  f.advance(hour);
  expect(await f.sweep()).toEqual({ checked: 0, expired: 0 });
  f.client.raiseEvent.mockRejectedValueOnce(new Error('private transport error'));
  expect((await f.decide(body.editId, 'approve')).status).toBe(200);
  await f.release();
  expect(await f.relay()).toEqual({ delivered: 1 });
  expect(f.client.raiseEvent.mock.calls[0]).toEqual([
    instanceId,
    'quorum-edit-decided',
    { id: 'quorum:' + body.editId + ':decided' },
  ]);
  expect(f.client.raiseEvent.mock.calls[1]).toEqual(f.client.raiseEvent.mock.calls[0]);
  expect(await f.check(input)).toEqual({
    state: 'APPLYING',
    deadlineAt: '2026-01-01T05:30:00.000Z',
  });
  await f.work(input, 'APPLYING');
  await f.work(input, 'APPLYING');
  expect(oneShot).toHaveBeenCalledTimes(2);
  expect(await f.check(input)).toEqual({ state: 'SUCCEEDED', deadlineAt: null });
  expect(
    await f.platform.knowledge.getArtifactContent(f.scope, { artifactId: f.source.logicalKey }),
  ).toMatchObject({ revision: 2, content: '# Revised' });
  expect(warn.mock.calls).toEqual([
    ['Workflow signal delivery pending'],
    ['Workflow signal delivery pending'],
  ]);
});

it('expires a missed start independently of a failing relay and rejects late model work', async () => {
  const oneShot = vi.fn();
  const f = await host(oneShot);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  f.client.startNew.mockRejectedValue(new Error('Unavailable'));
  await f.start();
  const { input } = f.client.startNew.mock.calls[0][1];
  await f.release();
  await expect(f.relay()).rejects.toMatchObject({ code: 'WORKFLOW_SIGNALS_PENDING' });
  f.advance(hour);
  expect(await f.sweep()).toEqual({ checked: 1, expired: 1 });
  expect(await f.sweep()).toEqual({ checked: 0, expired: 0 });
  await f.release();
  expect(await f.relay()).toEqual({ delivered: 1 });
  expect(f.client.startNew).toHaveBeenCalledTimes(2);
  await f.work(input, 'PLANNING');
  expect(oneShot).not.toHaveBeenCalled();
  expect(await f.check(input)).toEqual({ state: 'FAILED', deadlineAt: null });
});

it('ignores stale run IDs and serializes the review timer against a simultaneous sweep', async () => {
  const oneShot = vi.fn().mockResolvedValue({ ok: true, text: '{"items":[]}' });
  const f = await host(oneShot);
  await f.start();
  const { input } = f.client.startNew.mock.calls[0][1];
  await expect(f.work({ ...input, runId: 'different' }, 'PLANNING')).rejects.toThrow(
    'Quorum work failed',
  );
  expect(oneShot).not.toHaveBeenCalled();
  await f.work(input, 'PLANNING');
  f.advance(72 * hour);
  const [deadline] = await Promise.all([f.check(input), f.sweep()]);
  expect(deadline).toEqual({ state: 'CANCELLED', deadlineAt: null });
  expect((await f.decide(input.editId, 'approve')).status).toBe(409);
  const events = await f.platform.execution.listEvents(f.scope.intentId);
  expect(events.filter((e) => e.eventType === 'v2.quorum_edit.cancelled')).toHaveLength(1);
});

const sessionEnv = {
  QUORUM_SESSION_POOL_ORIGIN: 'https://quorum.fixture.region.azurecontainerapps.io',
  QUORUM_SESSION_SIGNING_KEY_ID: 'https://test.vault.azure.net/keys/worker/' + 'a'.repeat(32),
};
const settings = 'AzureFunctionsJobHost__extensions__durableTask__';
const hubEnv = {
  [settings + 'hubName']: 'EditHubV1',
  [settings + 'storageProvider__connectionName']: 'QuorumStorage',
  AZURE_CONTROL_CLIENT_ID: 'control',
  QuorumStorage__clientId: 'control',
  QuorumStorage__credential: 'managedidentity',
  QuorumStorage__blobServiceUri: 'https://jobs1.blob.core.windows.net',
  QuorumStorage__queueServiceUri: 'https://jobs1.queue.core.windows.net',
  QuorumStorage__tableServiceUri: 'https://jobs1.table.core.windows.net/',
};
it.each([
  { [settings + 'hubName']: 'bad-name' },
  { [settings + 'storageProvider__trackingStoreConnectionStringName']: 'alternate' },
  { [settings + 'storageProvider__trackingStoreConnectionName']: 'alternate' },
  { [settings + 'storageProvider__trackingStoreNamePrefix']: 'Other' },
  ...['0', '17', '1.5', '04'].map((value) => ({
    [settings + 'storageProvider__partitionCount']: value,
  })),
  { [settings + 'storageProvider__connectionName']: 'AzureWebJobsStorage' },
  { [settings + 'storageProvider__type']: 'alternate' },
  { QuorumStorage: 'ambiguous' },
  { QuorumStorage__clientId: 'other' },
  { QuorumStorage__credential: undefined },
  { QuorumStorage__blobServiceUri: 'http://jobs1.blob.core.windows.net' },
  { QuorumStorage__tableServiceUri: 'https://jobs2.table.core.windows.net' },
  { QuorumStorage__queueServiceUri: undefined },
])('rejects an ambiguous or incomplete task hub %j', (change) => {
  expect(() => quorumTaskHub({ ...hubEnv, ...change })).toThrow(/dedicated Quorum/);
});

it('checks the protected partition count including the implicit four-queue default', () => {
  const settingsKey = settings + 'storageProvider__partitionCount';
  expect(() => quorumTaskHub(hubEnv, 3)).toThrow(/dedicated Quorum/);
  for (const count of [1, 4, 16]) {
    const custom = { ...hubEnv, [settingsKey]: String(count) };
    expect(quorumTaskHub(custom, count)).toEqual(quorumTaskHub(hubEnv, 4));
    expect(() => quorumTaskHub(custom, 2)).toThrow(/dedicated Quorum/);
  }
});

it('checks the actual Durable input before admitting an edit or leasing signals', async () => {
  const hub = quorumTaskHub(hubEnv);
  expect(hub).toEqual({ name: 'EditHubV1', account: 'jobs1' });
  const f = await host(vi.fn(), hub);
  f.client.taskHubName = 'OtherHub';
  expect((await f.start()).status).toBe(501);
  expect(await f.platform.execution.listQuorumEdits(f.scope.intentId)).toEqual([]);
  await expect(f.relay()).rejects.toMatchObject({ code: 'WORKFLOW_UNAVAILABLE' });
  f.client.taskHubName = hub.name;
  expect((await f.start()).status).toBe(202);
  expect(f.client.startNew).toHaveBeenCalledOnce();
});

it('enables only an explicit private model origin and pins both the endpoint and the hub', () => {
  const control = randomUUID();
  const env = {
    ...hubEnv,
    PLATFORM_PROVIDER: 'azure',
    AZURE_QUORUM_ENABLED: 'true',
    AZURE_CONTROL_CLIENT_ID: control,
    QuorumStorage__clientId: control,
    ENTRA_TENANT_ID: randomUUID(),
    ENTRA_API_AUDIENCE: randomUUID(),
    COPILOT_OAUTH_CLIENT_ID: 'consent',
    QUORUM_MODEL_ORIGIN: 'https://model.example.invalid',
    QUORUM_MODEL_AUDIENCE: randomUUID(),
  };
  expect(azureQuorumConfiguration({})).toBeUndefined();
  const releaseSha256 = '1'.repeat(64);
  expect(
    azureQuorumConfiguration({ ...env, QUORUM_RELEASE_SHA256: releaseSha256 }).profile,
  ).toEqual({
    ...azureQuorumConfiguration(env).profile,
    releaseSha256,
  });
  expect(azureQuorumConfiguration({ ...env, AZURE_QUORUM_ENABLED: 'false' })).toBeUndefined();
  for (const change of [
    { PLATFORM_PROVIDER: 'local' },
    { AZURE_QUORUM_ENABLED: 'yes' },
    { QUORUM_RELEASE_SHA256: 'invalid' },
    { QUORUM_MODEL_ORIGIN: 'http://model.example.invalid' },
    { QUORUM_MODEL_ORIGIN: 'https://model.example.invalid/path?query' },
    { QUORUM_MODEL_ORIGIN: 'https://user@model.example.invalid' },
    { QUORUM_MODEL_AUDIENCE: env.ENTRA_API_AUDIENCE },
    { COPILOT_OAUTH_CLIENT_ID: '' },
  ])
    expect(() => azureQuorumConfiguration({ ...env, ...change })).toThrow();
  const route = azureQuorumConfiguration(env).profile.route;
  const sessions = { ...env, ...sessionEnv };
  const sessionRoute = azureQuorumConfiguration(sessions).profile.route;
  expect(sessionRoute).not.toBe(route);
  for (const change of [
    { QUORUM_SESSION_POOL_ORIGIN: 'https://other.fixture.region.azurecontainerapps.io' },
    { QUORUM_SESSION_SIGNING_KEY_ID: 'https://test.vault.azure.net/keys/worker/' + 'b'.repeat(32) },
  ])
    expect(azureQuorumConfiguration({ ...sessions, ...change }).profile.route).not.toBe(
      sessionRoute,
    );
  for (const change of [
    { QUORUM_SESSION_POOL_ORIGIN: undefined },
    { QUORUM_SESSION_POOL_ORIGIN: 'https://other.example.invalid' },
    { QUORUM_SESSION_POOL_ORIGIN: sessionEnv.QUORUM_SESSION_POOL_ORIGIN + '/path' },
    { QUORUM_SESSION_SIGNING_KEY_ID: undefined },
    { QUORUM_SESSION_SIGNING_KEY_ID: 'https://test.vault.azure.net/keys/worker' },
  ])
    expect(() => azureQuorumConfiguration({ ...sessions, ...change })).toThrow();
  expect(azureQuorumConfiguration({ ...env }).profile.route).toBe(route);
  for (const change of [
    { QUORUM_MODEL_ORIGIN: 'https://other.example.invalid' },
    { [settings + 'hubName']: 'OtherHub' },
    { COPILOT_OAUTH_CLIENT_ID: 'other' },
  ])
    expect(azureQuorumConfiguration({ ...env, ...change }).profile.route).not.toBe(route);
});

const privateEnv = () => ({
  PLATFORM_PROVIDER: 'azure',
  AZURE_QUORUM_ENABLED: 'true',
  AZURE_WORKFLOW_VERSION: 'test',
  AZURE_RUNTIME_PROFILE: 'test',
  AZURE_CONTROL_CLIENT_ID: randomUUID(),
  AZURE_QUORUM_CLIENT_ID: randomUUID(),
  ENTRA_TENANT_ID: randomUUID(),
  ENTRA_API_AUDIENCE: randomUUID(),
  ENTRA_API_SCOPE: 'access',
  ENTRA_PLATFORM_ADMIN_ROLE: 'admin',
  QUORUM_HUB_NAME: 'EditHubV1',
  QUORUM_STORAGE_ACCOUNT: 'jobs1',
  COPILOT_OAUTH_CLIENT_ID: 'consent',
  QUORUM_MODEL_ORIGIN: 'https://model.example.invalid',
  QUORUM_MODEL_AUDIENCE: randomUUID(),
  AZURE_POSTGRES_URL: 'postgres://user@database.invalid/test',
  AZURE_BLOB_ENDPOINT: 'https://test.blob.core.windows.net',
  AZURE_KEY_VAULT_URL: 'https://test.vault.azure.net',
});

it('registers only the private model route with a separate identity and an explicit isolated runner', async () => {
  const env = privateEnv();
  const http = vi.spyOn(app, 'http').mockImplementation(() => {});
  const hook = vi.spyOn(app.hook, 'appTerminate').mockImplementation(() => {});
  const invokeIsolated = vi.fn();
  await expect(registerQuorumModelHost({ env, pool })).rejects.toThrow('isolated');
  await expect(
    registerQuorumModelHost({
      env: { ...env, AZURE_QUORUM_CLIENT_ID: env.AZURE_CONTROL_CLIENT_ID.toUpperCase() },
      pool,
      invokeIsolated,
    }),
  ).rejects.toThrow('separate');
  const sessions = { ...env, ...sessionEnv };
  await expect(registerQuorumModelHost({ env, pool, useSessionPool: true })).rejects.toThrow();
  await expect(registerQuorumModelHost({ env: sessions, pool })).rejects.toThrow();
  await expect(registerQuorumModelHost({ env: sessions, pool, invokeIsolated })).rejects.toThrow();
  await expect(
    registerQuorumModelHost({ env: sessions, pool, invokeIsolated, useSessionPool: true }),
  ).rejects.toThrow();
  expect(http).not.toHaveBeenCalled();
  await registerQuorumModelHost({ env, pool, invokeIsolated });
  expect(http).toHaveBeenCalledOnce();
  const [, options] = http.mock.calls[0];
  expect(options).toMatchObject({ methods: ['POST'], route: 'quorum/invoke' });
  const res = await options.handler(
    new Request(env.QUORUM_MODEL_ORIGIN + '/api/quorum/invoke', { method: 'POST' }),
  );
  expect(res.status).toBe(403);
  expect(invokeIsolated).not.toHaveBeenCalled();
  await registerQuorumModelHost({ env: sessions, pool, useSessionPool: true });
  expect(http).toHaveBeenCalledTimes(2);
  expect(http.mock.calls[1][1].route).toBe('quorum/invoke');
  await hook.mock.calls[1][0]();
  await hook.mock.calls[0][0]();
});

it('indexes only the private session route on an explicitly enabled Functions host', async () => {
  const http = vi.spyOn(app, 'http').mockImplementation(() => {});
  const hook = vi.spyOn(app.hook, 'appTerminate').mockImplementation(() => {});
  await startQuorumModelHost({ env: {} });
  await startQuorumModelHost({ env: { AZURE_QUORUM_ENABLED: 'false' } });
  const env = {
    ...privateEnv(),
    ...sessionEnv,
    AZURE_BROKER_CLIENT_ID: randomUUID(),
    AZURE_COPILOT_TOKEN_VAULT_URL: 'https://tokens.vault.azure.net/',
    WEBSITE_DEFAULT_HOSTNAME: 'model-123.region.azurewebsites.net',
    QUORUM_MODEL_ORIGIN: undefined,
    AZURE_KEY_VAULT_URL: undefined,
  };
  for (const change of [
    { AZURE_QUORUM_ENABLED: 'yes' },
    { WEBSITE_DEFAULT_HOSTNAME: 'other.example.invalid' },
    { QUORUM_MODEL_ORIGIN: 'https://other.azurewebsites.net' },
    { AZURE_BROKER_CLIENT_ID: undefined },
    { AZURE_BROKER_CLIENT_ID: env.AZURE_QUORUM_CLIENT_ID.toUpperCase() },
    { AZURE_BROKER_CLIENT_ID: env.AZURE_CONTROL_CLIENT_ID },
    { AZURE_COPILOT_TOKEN_VAULT_URL: undefined },
    { AZURE_COPILOT_TOKEN_VAULT_URL: 'https://test.vault.azure.net/' },
    { QUORUM_SESSION_POOL_ORIGIN: undefined },
    { QUORUM_SESSION_SIGNING_KEY_ID: undefined },
  ])
    await expect(startQuorumModelHost({ env: { ...env, ...change }, pool })).rejects.toThrow();
  expect(http).not.toHaveBeenCalled();
  expect(hook).not.toHaveBeenCalled();
  await startQuorumModelHost({ env, pool });
  expect(http).toHaveBeenCalledOnce();
  expect(http.mock.calls[0][1]).toMatchObject({ route: 'quorum/invoke', methods: ['POST'] });
  expect(hook).toHaveBeenCalledOnce();
  await hook.mock.calls[0][0]();
});

it('excludes leased Quorum starts and samples only this host’s pending work', async ({
  onTestFinished,
}) => {
  const c = await localCollector(onTestFinished);
  const f = await host(vi.fn(), undefined, c.host('aidlc-api'));
  f.client.startNew.mockRejectedValueOnce(new Error('temporary'));
  expect((await f.start()).status).toBe(202);
  const pending = () => f.platform.outbox.pending({ quorumOnly: true });
  expect((await pending()).depth).toBe(0);
  await f.release();
  expect((await pending()).depth).toBe(1);
  expect(await f.relay()).toEqual({ delivered: 1 });
  await c.shutdown();
  expect(c.operations('queue.sample')).toEqual({ ok: 1 });
  expect(Object.keys(c.gauges('aidlc_queue_depth'))).toEqual(['quorum-signals']);
  expect((await pending()).depth).toBe(0);
});

it('marks a failed plan on the activity while preserving its Durable acknowledgement', async ({
  onTestFinished,
}) => {
  const c = await localCollector(onTestFinished);
  const f = await host(async () => ({ ok: false }), undefined, c.host('aidlc-api'));
  expect((await f.start()).status).toBe(202);
  const { input } = f.client.startNew.mock.calls[0][1];
  expect(await f.work(input, 'PLANNING')).toBe(true);
  expect(await f.check(input)).toMatchObject({ state: 'FAILED' });
  await c.shutdown();
  expect(c.operations('quorum.phase')).toEqual({ error: 1 });
});
