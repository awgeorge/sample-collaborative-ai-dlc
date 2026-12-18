import assert from 'node:assert/strict';
import test from 'node:test';
import { withVerifiedIntentDrain } from '../quorum-drain.mjs';
import { maintenance } from './helpers/intent-drain.mjs';
import { subscription } from './helpers/azure-functions-deployment.mjs';

function fixture() {
  const target = {
    prefix: 'aidlctest',
    subscription_id: subscription,
    tenant_id: '22222222-2222-2222-2222-222222222222',
    client_id: '33333333-3333-3333-3333-333333333333',
    publisher_id: '44444444-4444-4444-4444-444444444444',
    pool_origin: 'https://target.fixture.region.azurecontainerapps.io',
    settings: {
      'azure-intent-controller': {
        AZURE_INTENT_BROKER_CLIENT_ID: 'broker',
        AZURE_BROKER_CLIENT_ID: 'consent',
        AZURE_CONTROL_CLIENT_ID: 'control',
        AZURE_INTENT_GATEWAY_CLIENT_ID: 'gateway',
        AZURE_INTENT_CONTROLLER_CLIENT_ID: 'controller',
        IntentStorage__blobServiceUri: 'https://aidlctestijobs.blob.core.windows.net/',
        AzureFunctionsJobHost__extensions__durableTask__hubName: 'IntentRunV1',
        AzureFunctionsJobHost__extensions__durableTask__storageProvider__partitionCount: '6',
      },
    },
  };
  const { options, scan, env, state } = maintenance(target);
  const source = { ...target, pool_origin: 'https://source.fixture.region.azurecontainerapps.io' };
  return {
    state,
    env,
    source,
    target,
    run: () =>
      withVerifiedIntentDrain(
        {
          source,
          target,
          env,
          fetcher: scan,
          credential: options.drainCredential,
          database: options.drainDatabase,
        },
        ({ check }) => check(null),
      ),
  };
}

test('brackets both session pools and rejects incomplete or nonempty intent evidence', async () => {
  const good = fixture();
  assert.equal((await good.run()).queuesChecked, 7);
  assert.equal(good.state.scans, 2);
  for (const patch of [
    { inventory: { value: [] } },
    { instances: [{ RuntimeStatus: 'Suspended' }] },
    { depth: 1 },
    { occupied: new Set([good.source.pool_origin]) },
    { occupied: new Set([good.target.pool_origin]) },
  ]) {
    const f = fixture();
    Object.assign(f.state, patch);
    await assert.rejects(f.run());
  }
  for (const key of ['jobs', 'signals', 'runs']) {
    const f = fixture();
    f.state.row[key] = 1;
    await assert.rejects(f.run(), /remains/);
  }
});

test('blocks misrouted database, hub, verifier and partition settings before requests', async () => {
  for (const change of [
    { client_id: '33333333-3333-3333-3333-333333333333' },
    { database_user: 'admin' },
    { storage_account: 'aidlctestqjobs' },
    { partition_count: 4 },
    { hub_name: 'IntentRunV2' },
  ]) {
    const f = fixture();
    f.env.INTENT_DRAIN_BINDING = JSON.stringify({ ...f.state.verifier, ...change });
    await assert.rejects(f.run(), /intent drain/);
    assert.equal(f.state.scans, 0);
  }
});
