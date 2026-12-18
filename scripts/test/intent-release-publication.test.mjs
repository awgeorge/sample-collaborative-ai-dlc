import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { intentRouteHash, publishIntentRelease } from '../publish-intent-release.mjs';
import { intentFunctionTargets as targets } from '../package-azure-functions.mjs';
import { fixture, group, operation } from './helpers/azure-functions-deployment.mjs';
import { mockRegistry, mockJournal } from './helpers/azure-release.mjs';
import { fixtureImage, hash, revision } from './helpers/quorum-release.mjs';

const login = 'aidlctestimages.azurecr.io';
const registry = group + '/providers/Microsoft.ContainerRegistry/registries/aidlctestimages';
const journalUrl =
  'https://aidlctestobjects.blob.core.windows.net/intent-releases/applications.json';
const runtime = hash('runtime');
const roles = ['broker', 'gateway', 'controller'];
const hostnames = Object.fromEntries(
  roles.map((role) => [role, 'aidlctest-intent-' + role + '.region.azurewebsites.net']),
);
const id = (n) => '22222222-3333-4444-aaaa-00000000000' + n;
const origins = {
  INTENT_BROKER_ORIGIN: 'https://' + hostnames.broker,
  INTENT_GATEWAY_ORIGIN: 'https://' + hostnames.gateway,
};
function siteSettings(role, pool) {
  return {
    ...origins,
    INTENT_SESSION_SIGNING_KEY_ID:
      'https://aidlctest-broker.vault.azure.net/keys/intent-sessions/' + 'a'.repeat(32),
    AZURE_CONTROL_CLIENT_ID: id(4),
    AZURE_BROKER_CLIENT_ID: id(5),
    AZURE_INTENT_BROKER_CLIENT_ID: id(0),
    AZURE_INTENT_GATEWAY_CLIENT_ID: id(1),
    AZURE_INTENT_CONTROLLER_CLIENT_ID: id(2),
    ['AZURE_INTENT_' + role.toUpperCase() + '_ENABLED']: 'false',
    PLATFORM_PROVIDER: 'azure',
    AZURE_WORKFLOW_VERSION: 'v1',
    AZURE_RUNTIME_PROFILE: 'copilot',
    AZURE_POSTGRES_URL:
      'postgres://aidlctest-intent-' +
      role +
      '@aidlctest-postgres.postgres.database.azure.com/aidlc',
    AzureWebJobsStorage__credential: 'managedidentity',
    AzureWebJobsStorage__clientId: id(roles.indexOf(role)),
    ...(role === 'broker'
      ? {
          AZURE_KEY_VAULT_URL: 'https://aidlctest-broker.vault.azure.net/',
          AZURE_COPILOT_TOKEN_VAULT_URL: 'https://aidlctest-tokens.vault.azure.net/',
        }
      : { AZURE_BLOB_ENDPOINT: 'https://aidlctestobjects.blob.core.windows.net/' }),
    ...(role !== 'controller'
      ? { COPILOT_OAUTH_CLIENT_ID: 'fixture' }
      : {
          INTENT_SESSION_POOL_ORIGIN: pool,
          INTENT_RUNTIME_VERSION: runtime,
          AzureFunctionsJobHost__extensions__durableTask__hubName: 'IntentRunV1',
          AzureFunctionsJobHost__extensions__durableTask__storageProvider__connectionName:
            'IntentStorage',
          IntentStorage__credential: 'managedidentity',
          IntentStorage__clientId: id(2),
          ...Object.fromEntries(
            ['queue', 'table', 'blob'].map((service) => [
              'IntentStorage__' + service + 'ServiceUri',
              'https://aidlctestijobs.' + service + '.core.windows.net/',
            ]),
          ),
        }),
  };
}

async function setup(t, { managed, changeSettings, changeSite, ...behavior } = {}) {
  const accounts = {
    controller: 'aidlctestictrl',
    broker: 'aidlctestibroker',
    gateway: 'aidlctestigateway',
  };
  const { options, sent, calls, messages } = await fixture(t, {
    ...behavior,
    targets,
    changeSite(site, uploads) {
      if (managed) {
        const role = site.id.split('-').at(-1);
        const app = site.properties;
        app.serverFarmId = group + '/providers/Microsoft.Web/serverfarms/aidlctest-intent-' + role;
        app.virtualNetworkSubnetId =
          group +
          '/providers/Microsoft.Network/virtualNetworks/aidlctest-network/subnets/intent-' +
          role;
        Object.assign(app.functionAppConfig.deployment.storage, {
          type: 'blobContainer',
          value: 'https://' + accounts[role] + '.blob.core.windows.net/' + role + '-package',
        });
      }
      changeSite?.(site, uploads);
    },
  });
  const { directory, digests, binding } = options;
  const { manifest } = fixtureImage(directory, { runtimeVersion: runtime });
  const bytes = readFileSync(path.join(directory, 'worker/blobs/sha256', manifest.digest.slice(7)));
  const content = JSON.stringify({
    kind: 'intent',
    version: 1,
    revision,
    worker_digest: manifest.digest,
    runtime_version: runtime,
    functions: digests,
  });
  writeFileSync(path.join(directory, 'release.json'), content);
  const poolName = 'aidlctestintent' + manifest.digest.slice(7, 47);
  const poolOrigin = 'https://' + poolName + '.fixture.region.azurecontainerapps.io';
  const settings = Object.fromEntries(
    roles.map((role) => ['azure-intent-' + role, siteSettings(role, poolOrigin)]),
  );
  if (managed) {
    for (const role of roles)
      settings['azure-intent-' + role].AzureWebJobsStorage__accountName = accounts[role];
    settings[
      'azure-intent-controller'
    ].AzureFunctionsJobHost__extensions__durableTask__storageProvider__partitionCount = '6';
  }
  const pull =
    group + '/providers/Microsoft.ManagedIdentity/userAssignedIdentities/aidlctest-intent-pull';
  const identity = { type: 'UserAssigned', userAssignedIdentities: { [pull]: {} } };
  const container = {
    name: 'intent',
    image: login + '/intent-worker@' + manifest.digest,
    env: Object.entries({ ...origins, INTENT_SESSION_PUBLIC_KEY: 'fixture-public-key' }).map(
      ([name, value]) => ({ name, value }),
    ),
  };
  const pool = {
    provisioningState: 'Succeeded',
    poolManagementEndpoint: poolOrigin + '/',
    containerType: 'CustomContainer',
    poolManagementType: 'Dynamic',
    managedIdentitySettings: [{ identity: pull, lifecycle: 'None' }],
    scaleConfiguration: { maxConcurrentSessions: 3, readySessionInstances: 0 },
    sessionNetworkConfiguration: { status: 'EgressEnabled' },
    dynamicPoolConfiguration: {
      lifecycleConfiguration: { lifecycleType: 'Timed', cooldownPeriodInSeconds: 600 },
    },
    environmentId: group + '/providers/Microsoft.App/managedEnvironments/aidlctest-intent',
    customContainerTemplate: {
      registryCredentials: { server: login, identity: pull },
      ingress: { targetPort: 8080 },
      containers: [container],
    },
  };
  const properties = {
    provisioningState: 'Succeeded',
    loginServer: login,
    adminUserEnabled: false,
    anonymousPullEnabled: false,
    publicNetworkAccess: 'Disabled',
  };
  const remote = { writes: [], reads: 0, bytes };
  const journal = mockJournal(journalUrl);
  const common = {
    ...options,
    revision,
    approvedHash: hash(content),
    registryTransport: mockRegistry(login, 'intent-worker', manifest, bytes, remote),
    fetcher: async (url, request) => {
      const { pathname, origin } = new URL(url);
      if (origin === 'https://management.azure.com') {
        assert.equal(request.redirect, 'error');
        if (pathname === registry) return Response.json({ id: registry, properties });
        if (pathname.includes('/sessionPools/')) {
          assert.equal(pathname, group + '/providers/Microsoft.App/sessionPools/' + poolName);
          return Response.json({ id: pathname, properties: pool, identity });
        }
        if (pathname.endsWith('/config/appsettings/list')) {
          assert.equal(request.method, 'POST');
          const target = targets.find(
            (key) => pathname === binding.sites[key] + '/config/appsettings/list',
          );
          assert.ok(target);
          const live = structuredClone(settings[target]);
          changeSettings?.(target, live, sent);
          return Response.json({ properties: live });
        }
      }
      return options.fetcher(url, request);
    },
  };
  const { sites, ...base } = binding;
  Object.assign(base, { registry_id: registry, login_server: login });
  const worker = {
    ...common,
    stage: 'worker',
    binding: { ...base, kind: 'intent-worker', client_id: id(6) },
  };
  const apps = {
    ...common,
    stage: 'applications',
    env: { INTENT_RELEASE_FROM: 'initial' },
    journalTransport: journal,
    credential: {
      getToken: async (scope) =>
        scope[0] === 'https://storage.azure.com/.default'
          ? { token: 'fixture', expiresOnTimestamp: Date.now() + 3600000 }
          : options.credential.getToken(scope),
    },
    binding: {
      ...base,
      kind: 'intent-applications',
      publisher_id: id(6),
      sites,
      settings: structuredClone(settings),
      hostnames,
      pool_origin: poolOrigin,
      pool_settings: {
        max_sessions: 3,
        copilot_egress: 'business',
        route_sha256: intentRouteHash(settings),
        public_key_sha256: hash('fixture-public-key'),
      },
      worker_digest: manifest.digest,
      journal_url: journalUrl,
    },
  };
  return { worker, apps, remote, pool, container, properties, sent, calls, messages, journal };
}

test('only the intent publisher can upload a missing approved digest, once', async (t) => {
  const { worker, apps, remote, sent, properties } = await setup(t);
  delete remote.bytes;
  await assert.rejects(publishIntentRelease(apps));
  assert.deepEqual(remote.writes, []);
  properties.publicNetworkAccess = 'Enabled';
  await assert.rejects(publishIntentRelease(worker), /private/);
  properties.publicNetworkAccess = 'Disabled';
  const result = await publishIntentRelease(worker);
  assert.equal(result.runtime_version, runtime);
  assert.ok(remote.writes.length > 0);
  remote.writes = [];
  await publishIntentRelease(worker);
  assert.deepEqual(remote.writes, []);
  assert.deepEqual(sent, []);
});

test('rejects mixed roles, versions, approval and destinations before authentication', async (t) => {
  const { worker, apps, calls } = await setup(t);
  for (const bad of [
    { ...worker, stage: 'applications' },
    { ...apps, stage: 'worker' },
    { ...apps, stage: 'rollback' },
    { ...apps, approvedHash: hash('different') },
    { ...apps, env: {} },
    ...[
      { journal_url: journalUrl.replace('intent', 'quorum') },
      { publisher_id: apps.binding.client_id },
      { worker_digest: 'sha256:' + hash('other') },
      { pool_origin: apps.binding.pool_origin.replace('intent', 'quorum') },
      { kind: 'intent-worker' },
    ].map((change) => ({ ...apps, binding: { ...apps.binding, ...change } })),
  ])
    await assert.rejects(publishIntentRelease(bad));
  apps.binding.settings['azure-intent-controller'].INTENT_RUNTIME_VERSION = hash('other');
  apps.binding.pool_settings.route_sha256 = intentRouteHash(apps.binding.settings);
  await assert.rejects(publishIntentRelease(apps), /runtime/);
  assert.deepEqual(calls, []);
});

test('publishes both private peers before the controller and re-verifies completed receipts without uploads', async (t) => {
  const { apps, remote, journal, sent, messages } = await setup(t);
  const result = await publishIntentRelease(apps);
  assert.deepEqual(sent, targets);
  assert.equal(journal.version, 7);
  assert.match(journal.state.scope, /\/intent$/);
  assert.deepEqual(
    result.operations,
    targets.map((target) => ({ target, operation })),
  );
  assert.doesNotMatch(
    JSON.stringify([result, messages, journal.state]),
    /AZURE_|postgres:|fixture-public-key/,
  );
  apps.env.INTENT_JOURNAL_ANCHOR = JSON.stringify(result.journal_anchor);
  assert.deepEqual(await publishIntentRelease(apps), result);
  assert.deepEqual(sent, targets);
  assert.deepEqual(remote.writes, []);
  journal.metadata.get(journal.versionId).quorumparent = hash('rewritten');
  await assert.rejects(publishIntentRelease(apps));
  assert.deepEqual(sent, targets);
});

test('checks egress, isolation, pinned endpoints, signing key and image before any submission', async (t) => {
  for (const mutate of [
    ({ pool }) => (pool.sessionNetworkConfiguration.status = 'EgressDisabled'),
    ({ pool }) => (pool.managedIdentitySettings[0].lifecycle = 'All'),
    ({ container }) => (container.env[0].value = origins.INTENT_GATEWAY_ORIGIN),
    ({ container }) => (container.env.at(-1).value = 'substituted'),
    ({ container }) => container.env.push({ name: 'TOKEN', secretRef: 'invalid' }),
    ({ container }) => (container.image += '-different'),
    ({ container }) => (container.command = ['sh']),
  ]) {
    const f = await setup(t);
    mutate(f);
    await assert.rejects(publishIntentRelease(f.apps), /Live session pool/);
    assert.deepEqual(f.sent, []);
  }
});

test('refuses active sites, mismatched hub, credentials and alternate connection overrides', async (t) => {
  for (const change of [
    { AZURE_INTENT_CONTROLLER_ENABLED: 'true' },
    { IntentStorage: 'unapproved' },
    { AzureWebJobsStorage: 'unapproved' },
    { AzureFunctionsJobHost__extensions__durableTask__hubName: 'AnotherHub' },
    { AZURE_INTENT_BROKER_ENABLED: 'true' },
  ]) {
    const f = await setup(t, {
      changeSettings(target, settings) {
        if (target === targets[2]) Object.assign(settings, change);
      },
    });
    await assert.rejects(publishIntentRelease(f.apps), /private intent settings/);
    assert.deepEqual(f.sent, []);
  }
  const f = await setup(t, {
    changeSite(site) {
      site.properties.state = 'Running';
    },
  });
  await assert.rejects(publishIntentRelease(f.apps), /stopped private/);
  assert.deepEqual(f.sent, []);
});

test('a changed controller freezes further uploads until the original settings are restored', async (t) => {
  let drift = true;
  const f = await setup(t, {
    changeSettings(target, settings, sent) {
      if (drift && sent.length && target === targets[2])
        settings.INTENT_SESSION_POOL_ORIGIN = 'changed';
    },
  });
  await assert.rejects(publishIntentRelease(f.apps), /private intent settings/);
  assert.deepEqual(f.sent, [targets[0]]);
  await assert.rejects(
    publishIntentRelease({ ...f.apps, env: { INTENT_RELEASE_FROM: hash('other') } }),
    /exact pending/,
  );
  drift = false;
  await publishIntentRelease(f.apps);
  assert.deepEqual(f.sent, targets);
});

test('lost OneDeploy responses cannot trigger a blind retry', async (t) => {
  const f = await setup(t, {
    upload() {
      throw new Error('lost');
    },
  });
  await assert.rejects(publishIntentRelease(f.apps), /lost/);
  await assert.rejects(publishIntentRelease(f.apps), /Unresolved/);
  assert.deepEqual(f.sent, [targets[0]]);
});

test('only a confirmed failed tail can be resubmitted and legacy history is refused', async (t) => {
  let failed = true;
  const f = await setup(t, {
    status(target, sent) {
      if (failed && target === targets[1] && sent.length === 2)
        return Response.json({ properties: { deploymentId: operation, status: 'RuntimeFailed' } });
    },
    upload(target) {
      if (target === targets[1] && f.sent.length === 3) failed = false;
    },
  });
  await assert.rejects(publishIntentRelease(f.apps), /requires review/);
  await publishIntentRelease(f.apps);
  assert.deepEqual(f.sent, [targets[0], targets[1], targets[1], targets[2]]);
  f.journal.metadata.clear();
  await assert.rejects(publishIntentRelease(f.apps), /Unlinked/);
});

test('managed sites must retain the exact plan, subnet and private deployment container', async (t) => {
  const good = await setup(t, { managed: true });
  await publishIntentRelease(good.apps);
  assert.deepEqual(good.sent, targets);
  for (const mutate of [
    (app) => {
      app.virtualNetworkSubnetId = app.virtualNetworkSubnetId.replace('controller', 'gateway');
    },
    (app) => {
      delete app.serverFarmId;
    },
    (app) => {
      app.functionAppConfig.deployment.storage.value =
        'https://aidlctestijobs.blob.core.windows.net/controller-package';
    },
    (app) => {
      app.functionAppConfig.deployment.storage.type = 'other';
    },
  ]) {
    const f = await setup(t, {
      managed: true,
      changeSite(site) {
        if (site.id.endsWith('-controller')) mutate(site.properties);
      },
    });
    await assert.rejects(publishIntentRelease(f.apps), /managed intent site wiring/);
    assert.deepEqual(f.sent, []);
  }
});

test('managed host aliases, hub swaps and partition drift cannot replace pinned storage', async (t) => {
  for (const change of [
    { AzureWebJobsStorage__blobServiceUri: 'https://aidlctestijobs.blob.core.windows.net/' },
    { azurewebjobsstorage__accountName: 'different' },
    { AzureFunctionsJobHost__extensions__durableTask__storageProvider__partitionCount: '4' },
    { QuorumStorage__blobServiceUri: 'https://aidlctestijobs.blob.core.windows.net/' },
  ]) {
    const f = await setup(t, {
      managed: true,
      changeSettings(target, settings) {
        if (target === targets[2]) Object.assign(settings, change);
      },
    });
    await assert.rejects(
      publishIntentRelease(f.apps),
      /intent site wiring|private intent settings/,
    );
    assert.deepEqual(f.sent, []);
  }
  const { apps, calls } = await setup(t, { managed: true });
  const controller = apps.binding.settings['azure-intent-controller'];
  for (const service of ['table', 'queue', 'blob'])
    controller['IntentStorage__' + service + 'ServiceUri'] =
      'https://aidlctestictrl.' + service + '.core.windows.net/';
  apps.binding.pool_settings.route_sha256 = intentRouteHash(apps.binding.settings);
  await assert.rejects(publishIntentRelease(apps), /dispatch route/);
  assert.deepEqual(calls, []);
});
