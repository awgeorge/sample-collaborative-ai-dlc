import { localCollector } from './telemetry-fixture.js';
import { randomUUID } from 'node:crypto';
import { app } from '@azure/functions';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { startIntentController } from '../../../azure-api/intent-controller-host.js';
import { startIntentGateway } from '../../../azure-api/intent-gateway-host.js';
import { intentHostConfiguration } from '../azure/intent-configuration.js';
import { createDatabase } from '../postgres/database.js';

let pool;
beforeAll(() => {
  pool = createDatabase({
    provider: 'local',
    connectionString: process.env.PLATFORM_TEST_DATABASE,
  });
});
afterEach(() => vi.restoreAllMocks());
afterAll(async () => pool?.end());

const durable = 'AzureFunctionsJobHost__extensions__durableTask__';
const storage = durable + 'storageProvider__';
function environment(role) {
  const clientId = randomUUID();
  return {
    PLATFORM_PROVIDER: 'azure',
    AZURE_WORKFLOW_VERSION: randomUUID(),
    AZURE_RUNTIME_PROFILE: 'copilot',
    AZURE_POSTGRES_URL: 'postgres://service@db.postgres.database.azure.com/intent',
    AZURE_BLOB_ENDPOINT: 'https://artifacts.blob.core.windows.net',
    AZURE_CONTROL_CLIENT_ID: randomUUID(),
    AZURE_BROKER_CLIENT_ID: randomUUID(),
    AZURE_INTENT_CONTROLLER_CLIENT_ID: clientId,
    AZURE_INTENT_BROKER_CLIENT_ID: randomUUID(),
    AZURE_INTENT_GATEWAY_CLIENT_ID: randomUUID(),
    ['AZURE_INTENT_' + role + '_ENABLED']: 'true',
    WEBSITE_DEFAULT_HOSTNAME: role.toLowerCase() + '.azurewebsites.net',
    COPILOT_OAUTH_CLIENT_ID: randomUUID(),
    INTENT_GATEWAY_ORIGIN: 'https://gateway.azurewebsites.net',
    INTENT_BROKER_ORIGIN: 'https://broker.azurewebsites.net',
    INTENT_SESSION_SIGNING_KEY_ID:
      'https://signing.vault.azure.net/keys/intent/' + randomUUID().replaceAll('-', ''),
    ...(role === 'CONTROLLER'
      ? {
          INTENT_RUNTIME_VERSION: '1'.repeat(64),
          INTENT_SESSION_POOL_ORIGIN: 'https://intent.region.sessions.azurecontainerapps.io',
          [durable + 'hubName']: 'IntentHub',
          [storage + 'connectionName']: 'IntentStorage',
          IntentStorage__credential: 'managedidentity',
          IntentStorage__clientId: clientId,
          IntentStorage__blobServiceUri: 'https://intenttest.blob.core.windows.net/',
          IntentStorage__queueServiceUri: 'https://intenttest.queue.core.windows.net',
          IntentStorage__tableServiceUri: 'https://intenttest.table.core.windows.net',
        }
      : {}),
  };
}

function registrations() {
  const triggers = {};
  for (const type of ['http', 'timer', 'generic'])
    vi.spyOn(app, type).mockImplementation((name, options) => {
      triggers[name] = options;
    });
  const terminate = vi.spyOn(app.hook, 'appTerminate').mockImplementation(() => {});
  return { triggers, terminate };
}

it('keeps both packages dormant unless explicitly enabled', async () => {
  const { triggers, terminate } = registrations();
  for (const start of [startIntentController, startIntentGateway]) {
    await start({});
    await start({
      AZURE_INTENT_CONTROLLER_ENABLED: 'false',
      AZURE_INTENT_GATEWAY_ENABLED: 'false',
    });
  }
  expect(triggers).toEqual({});
  expect(terminate).not.toHaveBeenCalled();
});

it('registers only the isolated Durable workflow and timers and refuses a different bound hub', async () => {
  const { triggers, terminate } = registrations();
  const client = { taskHubName: 'WrongHub' };
  await startIntentController(environment('CONTROLLER'), { pool, getClient: () => client });
  expect(Object.keys(triggers).toSorted()).toEqual([
    'intent-run-v1',
    'intent-signals',
    'intent-step-v1',
    'intent-workers',
  ]);
  expect(terminate).toHaveBeenCalledOnce();
  const connect = vi.spyOn(pool, 'connect');
  await triggers['intent-workers'].handler({}, {});
  await expect(triggers['intent-signals'].handler({}, {})).rejects.toMatchObject({
    code: 'WORKFLOW_UNAVAILABLE',
  });
  expect(connect).not.toHaveBeenCalled();
  client.taskHubName = 'IntentHub';
  await triggers['intent-workers'].handler({}, {});
  expect(await triggers['intent-signals'].handler({}, {})).toEqual({ delivered: 0 });
  expect(connect).toHaveBeenCalled();
});

it('accepts only the two private POST routes and rejects browser traffic before SQL', async () => {
  const { triggers, terminate } = registrations();
  const env = environment('GATEWAY');
  await startIntentGateway(env, { pool });
  expect(Object.keys(triggers).toSorted()).toEqual(['intent-engine', 'intent-mcp']);
  expect(terminate).toHaveBeenCalledOnce();
  const connect = vi.spyOn(pool, 'connect');
  for (const name of ['engine', 'mcp']) {
    const route = triggers['intent-' + name];
    expect(route).toMatchObject({ methods: ['POST'], route: 'intent/' + name });
    const url = env.INTENT_GATEWAY_ORIGIN + '/api/' + route.route;
    for (const [target, headers] of [
      [url + '?other', {}],
      [url + '/other', {}],
      [url, { origin: 'https://app.invalid' }],
      [url, { cookie: 'session' }],
      [url, { authorization: 'Bearer test' }],
    ]) {
      const response = await route.handler(new Request(target, { method: 'POST', headers }));
      expect(response).toMatchObject({
        status: 403,
        body: '{}',
        headers: { 'Cache-Control': 'no-store' },
      });
    }
  }
  expect(connect).not.toHaveBeenCalled();
});

it('blocks host, identity, key, pool, hub and storage drift before activation', async () => {
  const { triggers, terminate } = registrations();
  const env = environment('CONTROLLER');
  for (const patch of [
    { AZURE_INTENT_CONTROLLER_ENABLED: '1' },
    { AZURE_INTENT_GATEWAY_ENABLED: 'true' },
    { AZURE_QUORUM_ENABLED: 'true' },
    { AZURE_INTENT_GATEWAY_CLIENT_ID: env.AZURE_INTENT_CONTROLLER_CLIENT_ID.toUpperCase() },
    { AZURE_INTENT_BROKER_CLIENT_ID: env.AZURE_BROKER_CLIENT_ID },
    { INTENT_BROKER_ORIGIN: env.INTENT_GATEWAY_ORIGIN },
    { INTENT_GATEWAY_ORIGIN: 'https://other.example.invalid' },
    { INTENT_GATEWAY_ORIGIN: 'https://gateway.scm.azurewebsites.net' },
    { INTENT_BROKER_ORIGIN: 'https://broker.privatelink.azurewebsites.net' },
    { WEBSITE_DEFAULT_HOSTNAME: 'gateway.azurewebsites.net' },
    { INTENT_SESSION_SIGNING_KEY_ID: env.INTENT_SESSION_SIGNING_KEY_ID + '?' },
    { INTENT_RUNTIME_VERSION: 'latest' },
    { QUORUM_STORAGE_ACCOUNT: 'intenttest' },
    { QUORUM_SESSION_POOL_ORIGIN: env.INTENT_SESSION_POOL_ORIGIN },
    { QuorumStorage__blobServiceUri: env.IntentStorage__blobServiceUri },
    { [storage + 'connectionName']: 'QuorumStorage' },
    { [storage + 'trackingStoreConnectionName']: 'other' },
    { IntentStorage: 'connection-string' },
    { IntentStorage__clientId: randomUUID() },
    { IntentStorage__queueServiceUri: 'https://other.queue.core.windows.net' },
    { ENTRA_BUSINESS_ROLE_MAPPINGS: '{}' },
  ])
    await expect(startIntentController({ ...env, ...patch }, { pool })).rejects.toThrow();
  const gateway = environment('GATEWAY');
  for (const patch of [
    { COPILOT_OAUTH_CLIENT_ID: '' },
    { WEBSITE_DEFAULT_HOSTNAME: 'broker.azurewebsites.net' },
  ])
    await expect(startIntentGateway({ ...gateway, ...patch }, { pool })).rejects.toThrow();
  const broker = environment('BROKER');
  expect(intentHostConfiguration(broker, 'BROKER').endpoints.copilotEndpoint).toBe(
    broker.INTENT_BROKER_ORIGIN + '/api/intent/copilot',
  );
  expect(() =>
    intentHostConfiguration(
      { ...broker, WEBSITE_DEFAULT_HOSTNAME: 'gateway.azurewebsites.net' },
      'BROKER',
    ),
  ).toThrow();
  expect(terminate).not.toHaveBeenCalled();
  expect(triggers).toEqual({});
});

it('samples the bound signal and worker queues on the existing relay timer', async ({
  onTestFinished,
}) => {
  const c = await localCollector(onTestFinished);
  const { triggers, terminate } = registrations();
  await startIntentController(
    { ...environment('CONTROLLER'), ...c.env },
    { pool, getClient: () => ({ taskHubName: 'IntentHub' }) },
  );
  expect(Object.keys(triggers).toSorted()).toEqual([
    'intent-run-v1',
    'intent-signals',
    'intent-step-v1',
    'intent-workers',
  ]);
  expect(await triggers['intent-signals'].handler({}, {})).toEqual({ delivered: 0 });
  for (const [close] of terminate.mock.calls) await close();
  expect(c.gauges('aidlc_queue_depth')).toEqual({ 'intent-signals': 0, workers: 0 });
  expect(c.gauges('aidlc_queue_oldest_age')).toEqual({ 'intent-signals': 0, workers: 0 });
});
