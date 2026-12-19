import { encodedKey, isolationPool } from './helpers/worker-isolation.mjs';
import { deploymentDigest, intentDashboardDigest } from '../azure-deployment-evidence.mjs';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { preflightAzure } from '../azure-preflight.mjs';
import { smokeAzure } from '../azure-smoke.mjs';
import { intentRouteHash, publishIntentRelease } from '../publish-intent-release.mjs';
import { intentFunctionTargets as targets } from '../package-azure-functions.mjs';
import { fixture, group, operation } from './helpers/azure-functions-deployment.mjs';
import { maintenance } from './helpers/intent-drain.mjs';
import { mockRegistry, mockJournal } from './helpers/azure-release.mjs';
import { fixtureImage, hash, revision } from './helpers/quorum-release.mjs';

const reviewed = readFileSync(
  new URL('../../lambda/shared/platform/intent-npm-approval.json', import.meta.url),
);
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

async function setup(
  t,
  { managed, version = runtime, catalog = reviewed, changeSettings, changeSite, ...behavior } = {},
) {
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
  const npmApproval = catalog ? hash(catalog) : undefined;
  if (catalog) writeFileSync(path.join(directory, 'npm-approval.json'), catalog);
  const { manifest } = fixtureImage(directory, { runtimeVersion: version, npmApproval });
  const bytes = readFileSync(path.join(directory, 'worker/blobs/sha256', manifest.digest.slice(7)));
  const content = JSON.stringify({
    kind: 'intent',
    version: catalog ? 2 : 1,
    npm_approval_sha256: npmApproval,
    revision,
    worker_digest: manifest.digest,
    runtime_version: version,
    functions: digests,
  });
  writeFileSync(path.join(directory, 'release.json'), content);
  const poolName = 'aidlctestintent' + manifest.digest.slice(7, 47);
  const poolOrigin = 'https://' + poolName + '.fixture.region.azurecontainerapps.io';
  const settings = Object.fromEntries(
    roles.map((role) => ['azure-intent-' + role, siteSettings(role, poolOrigin)]),
  );
  settings['azure-intent-controller'].INTENT_RUNTIME_VERSION = version;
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
    env: Object.entries({
      ...origins,
      INTENT_SESSION_PUBLIC_KEY: encodedKey,
      WORKER_NETWORK_PROFILE: 'aidlctest:business',
    }).map(([name, value]) => ({ name, value })),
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
    env: { INTENT_APPROVED_NPM_SHA256: npmApproval },
    binding: { ...base, kind: 'intent-worker', client_id: id(6) },
  };
  const apps = {
    ...common,
    stage: 'applications',
    env: { INTENT_RELEASE_FROM: 'initial', INTENT_APPROVED_NPM_SHA256: npmApproval },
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
        public_key_sha256: hash(encodedKey),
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
  assert.equal(result.npm_approval_sha256, hash(reviewed));
  assert.ok(remote.writes.length > 0);
  remote.writes = [];
  await publishIntentRelease(worker);
  assert.deepEqual(remote.writes, []);
  assert.deepEqual(sent, []);
});

test('forward publication requires the protected npm digest, candidate and trusted checkout to agree before authentication', async (t) => {
  for (const catalog of [reviewed, Buffer.concat([reviewed, Buffer.from('\n')]), null]) {
    const { worker, apps, calls, remote, sent } = await setup(t, { catalog });
    const approvals = [undefined, '', hash('other')];
    if (catalog !== reviewed) approvals.push(catalog ? hash(catalog) : hash(reviewed));
    for (const options of [worker, apps]) {
      for (const digest of approvals) {
        await assert.rejects(
          publishIntentRelease({
            ...options,
            env: { ...options.env, INTENT_APPROVED_NPM_SHA256: digest },
          }),
          /intent npm approval/,
        );
      }
    }
    assert.deepEqual(calls, []);
    assert.deepEqual(remote.writes, []);
    assert.equal(remote.reads, 0);
    assert.deepEqual(sent, []);
  }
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
    ({ container }) =>
      (container.env.find(({ name }) => name === 'INTENT_SESSION_PUBLIC_KEY').value =
        'substituted'),
    ({ container }) =>
      (container.env.find(({ name }) => name === 'WORKER_NETWORK_PROFILE').value =
        'aidlctest:enterprise'),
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
    publishIntentRelease({ ...f.apps, env: { ...f.apps.env, INTENT_RELEASE_FROM: hash('other') } }),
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

const githubSettings = {
  INTENT_GITHUB_REPOSITORIES: JSON.stringify([
    {
      projectId: 'demo',
      repo: 'sample/app',
      repositoryId: 23,
      installationId: 42,
      baseBranch: 'main',
    },
  ]),
  INTENT_GITHUB_APP_ID: '123',
  INTENT_GITHUB_APP_KEY_ID: 'https://aidlctest-git.vault.azure.net/keys/github/' + 'b'.repeat(32),
};

async function hosted(t, github = false, dashboard = false) {
  const api =
    dashboard &&
    (
      await fixture(t, {
        targets: ['azure-api'],
        changeSite(site) {
          if (faults.liveApi) site.properties.state = 'Running';
        },
      })
    ).options;
  const running = new Set(),
    writes = [],
    pools = new Map();
  let settings, journal, guard;
  const faults = {};
  const functions = {
    broker: ['intent-copilot-redemption'],
    gateway: ['intent-engine', 'intent-mcp'],
    controller: ['intent-run-v1', 'intent-step-v1', 'intent-signals', 'intent-workers'],
  };
  async function candidate(version, packageSuffix = version) {
    const f = await setup(t, {
      managed: true,
      version,
      packageSuffix,
      changeSite(site) {
        if (running.has(site.id.split('-').at(-1))) site.properties.state = 'Running';
      },
      changeSettings(target, live) {
        Object.assign(live, settings[target]);
      },
      upload(target) {
        if (faults.busyAfter === target) guard.state.depth = 1;
        if (faults.upload === target) throw new Error('lost upload');
      },
    });
    const { apps } = f;
    const { binding, fetcher } = apps;
    if (github) {
      Object.assign(binding.settings['azure-intent-controller'], githubSettings);
      binding.pool_settings.route_sha256 = intentRouteHash(binding.settings);
    }
    if (dashboard) {
      const controller = binding.settings['azure-intent-controller'];
      const [repository] = JSON.parse(controller.INTENT_GITHUB_REPOSITORIES);
      controller.INTENT_GITHUB_REPOSITORIES = JSON.stringify([
        { ...repository, issueReaderInstallationId: 94 },
      ]);
      binding.dashboard = {
        ENTRA_API_AUDIENCE: id(6),
        ENTRA_API_SCOPE: 'access',
        ENTRA_PLATFORM_ADMIN_ROLE: 'admin',
        APPLICATION_ORIGIN: 'https://app.example.org',
        INTENT_COPILOT_MODEL: 'pinned-v1',
        INTENT_GITHUB_READER_APP_ID: '456',
        INTENT_GITHUB_READER_KEY_ID:
          'https://aidlctest-git.vault.azure.net/keys/reader/' + 'e'.repeat(32),
      };
      binding.pool_settings.route_sha256 = intentRouteHash(binding.settings, binding.dashboard);
      f.dashboard = {
        ...binding.dashboard,
        PLATFORM_PROVIDER: 'azure',
        AZURE_CONTROL_CLIENT_ID: id(4),
        ENTRA_TENANT_ID: binding.tenant_id,
        AZURE_POSTGRES_URL:
          'postgres://aidlctest-control@aidlctest-postgres.postgres.database.azure.com/aidlc',
        AZURE_BLOB_ENDPOINT: controller.AZURE_BLOB_ENDPOINT,
        AZURE_RUNTIME_PROFILE: 'copilot',
        AZURE_WORKFLOW_VERSION: 'v1',
        COPILOT_OAUTH_CLIENT_ID: 'fixture',
        AZURE_INTENT_START_ENABLED: 'true',
        INTENT_HUB_NAME: 'IntentRunV1',
        INTENT_STORAGE_ACCOUNT: 'aidlctestijobs',
        INTENT_RELEASE_SHA256: apps.approvedHash,
        INTENT_GITHUB_REPOSITORIES: controller.INTENT_GITHUB_REPOSITORIES,
      };
    }
    const own = maintenance(binding);
    guard ??= own;
    journal ??= f.journal;
    pools.set(new URL(binding.pool_origin).hostname.split('.')[0], fetcher);
    settings = structuredClone(binding.settings);
    Object.assign(apps, guard.options, { journalTransport: journal });
    Object.assign(apps.env, guard.env);
    apps.fetcher = async (url, request) => {
      const { pathname } = new URL(url);
      if (dashboard && pathname.startsWith(api.binding.sites['azure-api'])) {
        if (pathname.endsWith('/config/appsettings/list')) {
          assert.equal(request.method, 'POST');
          return Response.json({ properties: { ...f.dashboard, ...faults.api?.(running) } });
        }
        assert.equal(request.method, 'GET');
        return api.fetcher(url, request);
      }
      if (pathname.includes('/sessionPools/'))
        return pools.get(pathname.split('/').at(-1))(url, request);
      const target = targets.find((name) => pathname.startsWith(binding.sites[name]));
      if (!target && request.cache === 'no-store') {
        faults.duringScan?.();
        return guard.scan(url, request);
      }
      if (!target) return fetcher(url, request);
      const role = target.split('-').at(-1);
      const suffix = pathname.slice(binding.sites[target].length);
      if (suffix === '/functions')
        return Response.json({
          value:
            faults.missing === role
              ? []
              : functions[role].map((name) => ({
                  id: binding.sites[target] + '/functions/' + name,
                  properties: { isDisabled: false },
                })),
        });
      if (suffix === '/config/appsettings') {
        assert.equal(request.method, 'PUT');
        assert.ok(!running.has(role));
        writes.push('settings ' + role);
        settings[target] = JSON.parse(request.body).properties;
        return Response.json({});
      }
      if (suffix === '/start' || suffix === '/stop') {
        assert.equal(request.method, 'POST');
        writes.push(suffix + ' ' + role);
        if (suffix === '/start') running.add(role);
        else running.delete(role);
        if (faults.lost === role && suffix === '/start') throw new Error('lost start');
        return Response.json({});
      }
      if (faults.status && suffix.startsWith('/deploymentStatus/'))
        return Response.json({ properties: { deploymentId: operation, status: faults.status } });
      return fetcher(url, request);
    };
    return f;
  }
  const first = await candidate(runtime);
  const initial = await publishIntentRelease(first.apps);
  const stage = (f, action, receipt = initial, env = {}) =>
    publishIntentRelease({
      ...f.apps,
      stage: action,
      env: {
        ...f.apps.env,
        ...(action !== 'applications' && { INTENT_APPROVED_NPM_SHA256: undefined }),
        INTENT_ACTIVATION_ENABLED: 'true',
        ...(action === 'applications' && {
          INTENT_SOURCE_BINDING: JSON.stringify(first.apps.binding),
        }),
        INTENT_RELEASE_FROM: receipt.sha256,
        INTENT_JOURNAL_ANCHOR: JSON.stringify(receipt.journal_anchor),
        ...env,
      },
    });
  return {
    first,
    initial,
    candidate,
    stage,
    state: guard.state,
    running,
    writes,
    faults,
    journal,
    settings: () => settings,
  };
}

test('activates verified peers first, admits last, and closes admission without stopping busy work', async (t) => {
  const { stage, first, initial, running, writes, state } = await hosted(t);
  assert.ok((await stage(first, 'readiness')).ready);
  assert.deepEqual(writes, []);
  await stage(first, 'activate');
  assert.deepEqual([...running], roles);
  assert.equal(state.row.active, initial.sha256);
  const length = writes.length;
  await stage(first, 'activate');
  assert.equal(writes.length, length);
  state.row.jobs = 1;
  await assert.rejects(stage(first, 'drain'), /remains/);
  assert.equal(state.row.active, null);
  assert.deepEqual([...running], roles);
  state.row.jobs = 0;
  await stage(first, 'drain');
  assert.equal(running.size, 0);
  assert.deepEqual(
    writes.filter((value) => value.startsWith('/stop')),
    ['/stop controller', '/stop gateway', '/stop broker'],
  );
});

test('activation requires a current receipt, explicit enablement, successful registrations and empty queues', async (t) => {
  const { first, stage, writes, faults, state, running } = await hosted(t);
  await assert.rejects(
    stage(first, 'activate', undefined, { INTENT_ACTIVATION_ENABLED: 'false' }),
    /protected/,
  );
  await assert.rejects(
    stage(first, 'activate', undefined, { INTENT_RELEASE_FROM: hash('stale') }),
    /current verified/,
  );
  faults.status = true;
  await assert.rejects(stage(first, 'activate'), /deployment operation/);
  faults.status = false;
  state.depth = 1;
  await assert.rejects(stage(first, 'activate'), /remains/);
  state.depth = 0;
  assert.deepEqual(writes, []);
  for (const fault of ['missing', 'lost']) {
    faults[fault] = 'gateway';
    await assert.rejects(stage(first, 'activate'), /requested state|lost start/);
    assert.equal(state.row.active, null);
    assert.equal(running.size, 0);
    delete faults[fault];
  }
  await stage(first, 'activate');
  assert.equal(running.size, 3);
});

const rollbackEnv = ({ apps }) => ({
  INTENT_ROLLBACK_ENABLED: 'true',
  INTENT_SOURCE_BINDING: JSON.stringify(apps.binding),
});

test('rollback drains both pools, resumes verified uploads and leaves the predecessor stopped', async (t) => {
  const { first, initial, stage, candidate, settings, state, running, writes, faults } =
    await hosted(t);
  const second = await candidate(hash('second'));
  const next = await stage(second, 'applications');
  await stage(second, 'activate', next);
  const restore = (changes) =>
    stage(first, 'rollback', next, { ...rollbackEnv(second), ...changes });
  const before = writes.length;
  await assert.rejects(restore({ INTENT_ROLLBACK_ENABLED: 'false' }), /protected/);
  await assert.rejects(restore(rollbackEnv(first)), /release source/);
  assert.equal(writes.length, before);
  assert.equal(state.row.active, next.sha256);
  for (const f of [second, first]) {
    state.occupied.add(f.apps.binding.pool_origin);
    await assert.rejects(restore(), /remains/);
    assert.equal(state.row.active, null);
    assert.equal(running.size, 3);
    assert.equal(writes.length, before);
    state.occupied.clear();
  }
  faults.busyAfter = targets[0];
  await assert.rejects(restore(), /remains/);
  assert.equal(running.size, 0);
  assert.equal(state.row.active, null);
  assert.deepEqual(first.sent, [...targets, targets[0]]);
  assert.deepEqual(settings(), first.apps.binding.settings);
  await assert.rejects(stage(second, 'activate', next), /current verified/);
  state.depth = 0;
  delete faults.busyAfter;
  const recovered = await restore();
  assert.equal(recovered.sha256, initial.sha256);
  assert.equal(recovered.active, false);
  assert.equal(running.size, 0);
  await restore();
  assert.deepEqual(first.sent, [...targets, ...targets]);
  await stage(first, 'activate', recovered);
  assert.equal(state.row.active, initial.sha256);
});

test('rollback verifies a partial forward operation before switching routes and preserves the source on retry', async (t) => {
  const { first, initial, stage, candidate, settings, state, faults, writes } = await hosted(t);
  const second = await candidate(hash('second'));
  faults.busyAfter = targets[0];
  await assert.rejects(stage(second, 'applications'), /remains/);
  state.depth = 0;
  const restore = () =>
    stage(first, 'rollback', initial, {
      ...rollbackEnv(second),
      INTENT_RELEASE_FROM: second.apps.approvedHash,
    });
  faults.status = 'BuildInProgress';
  await assert.rejects(restore(), /deployment operation/);
  assert.deepEqual(writes, []);
  assert.deepEqual(settings(), second.apps.binding.settings);
  delete faults.status;
  await assert.rejects(restore(), /remains/);
  state.depth = 0;
  delete faults.busyAfter;
  await restore();
  await restore();
  assert.deepEqual(first.sent, [...targets, ...targets]);
  assert.deepEqual(settings(), first.apps.binding.settings);
});

test('an unrecorded OneDeploy response blocks activation, recovery and rollback', async (t) => {
  const { first, stage, candidate, faults, writes } = await hosted(t);
  const second = await candidate(hash('second'));
  faults.upload = targets[0];
  await assert.rejects(stage(second, 'applications'), /lost upload/);
  await assert.rejects(stage(first, 'activate'), /current verified/);
  await assert.rejects(stage(second, 'applications'), /OneDeploy/);
  await assert.rejects(
    stage(first, 'rollback', undefined, {
      ...rollbackEnv(second),
      INTENT_RELEASE_FROM: second.apps.approvedHash,
    }),
    /OneDeploy/,
  );
  assert.deepEqual(writes, []);
  assert.deepEqual(second.sent, [targets[0]]);
});

test('keeps the approved GitHub controller binding through activation, drain and rollback', async (t) => {
  const { first, stage, candidate, settings } = await hosted(t, true);
  const controller = () => settings()['azure-intent-controller'];
  controller().INTENT_GITHUB_APP_ID = '999';
  await assert.rejects(stage(first, 'activate'), /private intent settings/);
  Object.assign(controller(), githubSettings);
  await stage(first, 'activate');
  await stage(first, 'drain');
  const second = await candidate(runtime, 'github-update');
  const next = await stage(second, 'applications');
  await stage(second, 'activate', next);
  await stage(first, 'rollback', next, rollbackEnv(second));
  assert.deepEqual(settings(), first.apps.binding.settings);
  for (const [name, value] of Object.entries(githubSettings))
    assert.equal(controller()[name], value);
});

test('rejects partial, malformed and misplaced GitHub settings before deployment', async (t) => {
  for (const [role, settings] of [
    ['broker', githubSettings],
    ['gateway', githubSettings],
    ['controller', { INTENT_GITHUB_REPOSITORIES: '[]' }],
    ['controller', { ...githubSettings, INTENT_GITHUB_REPOSITORIES: '[]' }],
    [
      'controller',
      {
        ...githubSettings,
        INTENT_GITHUB_APP_KEY_ID: 'https://aidlctest-git.vault.azure.net/keys/github',
      },
    ],
  ]) {
    const { apps, calls } = await setup(t);
    Object.assign(apps.binding.settings['azure-intent-' + role], settings);
    apps.binding.pool_settings.route_sha256 = intentRouteHash(apps.binding.settings);
    await assert.rejects(
      publishIntentRelease(apps),
      /GitHub binding|hosted GitHub binding|version-pinned/,
    );
    assert.deepEqual(calls, []);
  }
});

test('ZIP-only rollback on the same pool keeps the controller on the verified route', async (t) => {
  const { first, stage, candidate, writes, settings, running } = await hosted(t);
  const second = await candidate(runtime, 'zip-only');
  const next = await stage(second, 'applications');
  await stage(second, 'activate', next);
  writes.length = 0;
  await stage(first, 'rollback', next, rollbackEnv(second));
  assert.equal(running.size, 0);
  assert.deepEqual(settings(), first.apps.binding.settings);
  assert.equal(writes.filter((write) => write === 'settings controller').length, 1);
  assert.deepEqual(first.sent, [...targets, ...targets]);
});

test('a lost admission response does not shut down potentially active work', async (t) => {
  const { first, stage, state, running, writes, initial } = await hosted(t);
  const db = first.apps.drainDatabase;
  first.apps.drainDatabase = (target, credential, work) =>
    db(target, credential, (inspect, setActive) =>
      work(inspect, async (...args) => {
        await setActive(...args);
        throw new Error('lost admission response');
      }),
    );
  await assert.rejects(stage(first, 'activate'), /lost admission/);
  assert.equal(state.row.active, initial.sha256);
  assert.equal(running.size, 3);
  const before = writes.length;
  state.row.jobs = 1;
  assert.equal((await stage(first, 'activate')).active, true);
  assert.equal(writes.length, before);
});

test('refuses to replace unmanaged settings and to publish against an active release', async (t) => {
  const { first, stage, settings, writes, state } = await hosted(t);
  const controller = settings()[targets.at(-1)];
  controller.EXTRA = 'unexpected';
  await assert.rejects(stage(first, 'activate'), /private intent settings/);
  assert.equal(state.row.active, null);
  assert.deepEqual(writes, []);
  delete controller.EXTRA;
  await stage(first, 'activate');
  await assert.rejects(publishIntentRelease(first.apps), /active intent release/);
  assert.deepEqual(first.sent, targets);
});

test('drain works after artifact expiry only with the pinned source, revision and journal anchor', async (t) => {
  const { first, stage, initial, state, running } = await hosted(t);
  await stage(first, 'activate');
  first.apps.directory = path.join(first.apps.directory, 'expired');
  delete first.remote.bytes;
  await assert.rejects(stage(first, 'drain', initial, { INTENT_JOURNAL_ANCHOR: '' }), /protected/);
  await assert.rejects(
    stage(first, 'drain', initial, {
      INTENT_JOURNAL_ANCHOR: JSON.stringify({
        ...initial.journal_anchor,
        chain_sha256: hash('wrong'),
      }),
    }),
    /anchor/,
  );
  first.apps.revision = 'b'.repeat(40);
  await assert.rejects(stage(first, 'drain'), /current verified/);
  first.apps.revision = revision;
  assert.equal(state.row.active, initial.sha256);
  assert.equal(running.size, 3);
  await stage(first, 'drain');
  assert.equal(state.row.active, null);
  assert.equal(running.size, 0);
  await assert.rejects(stage(first, 'activate'));
});

test('a managed forward switch must prove the previous route and share its hub, signing key and peers', async (t) => {
  const { first, stage, candidate, state } = await hosted(t);
  const next = await candidate(hash('next'));
  await assert.rejects(
    stage(next, 'applications', undefined, { INTENT_SOURCE_BINDING: '' }),
    /release source/,
  );
  await assert.rejects(
    stage(next, 'applications', undefined, { INTENT_JOURNAL_ANCHOR: '' }),
    /protected/,
  );
  const old = structuredClone(first.apps.binding);
  old.settings['azure-intent-controller'].AzureFunctionsJobHost__extensions__durableTask__hubName =
    'OtherHub';
  await assert.rejects(
    stage(next, 'applications', undefined, { INTENT_SOURCE_BINDING: JSON.stringify(old) }),
    /release source/,
  );
  const current = next.apps.binding;
  current.settings[
    'azure-intent-controller'
  ].AzureFunctionsJobHost__extensions__durableTask__hubName = 'OtherHub';
  current.pool_settings.route_sha256 = intentRouteHash(current.settings);
  await assert.rejects(
    stage(next, 'applications', undefined, {
      INTENT_DRAIN_BINDING: JSON.stringify({ ...state.verifier, hub_name: 'OtherHub' }),
    }),
    /release source/,
  );
  assert.deepEqual(next.sent, []);
});

test('a registered maintenance identity cannot be silently dropped from the release binding', async (t) => {
  const { first, stage } = await hosted(t);
  delete first.apps.binding.drain_client_id;
  await assert.rejects(stage(first, 'applications'), /drain route/);
});

test('rechecks site settings after long scans and registrations before opening admission', async (t) => {
  const { first, stage, writes, settings, faults, state, running } = await hosted(t);
  faults.duringScan = () => {
    if (writes.length === 1) settings()[targets[0]].EXTRA = 'drift';
  };
  await assert.rejects(stage(first, 'activate'), /private intent settings/);
  assert.deepEqual(writes, ['settings broker']);
  assert.equal(state.row.active, null);
  assert.equal(settings()[targets[0]].AZURE_INTENT_BROKER_ENABLED, 'true');
  delete settings()[targets[0]].EXTRA;
  faults.duringScan = () => {
    if (running.size === 3) faults.missing = 'gateway';
  };
  await assert.rejects(stage(first, 'activate'), /registration mismatch/);
  assert.equal(running.size, 0);
  assert.equal(state.row.active, null);
  assert.deepEqual(settings(), first.apps.binding.settings);
});

test('checks the private API against the manifest, controller and GitHub reader before admission', async (t) => {
  const { first, stage, initial, writes, state, faults, running } = await hosted(t, true, true);
  assert.ok((await stage(first, 'readiness')).ready);
  for (const change of [
    { INTENT_RELEASE_SHA256: hash('stale') },
    { ENTRA_API_AUDIENCE: id(7) },
    { ENTRA_API_SCOPE: 'other' },
    { ENTRA_PLATFORM_ADMIN_ROLE: 'other' },
    { AZURE_COPILOT_TOKEN_VAULT_URL: 'unexpected' },
    { QuorumStorage: 'overridden' },
    { QuorumStorage__accountName: 'aidlctestijobs' },
    { INTENT_HUB_NAME: 'OtherHub' },
    { INTENT_STORAGE_ACCOUNT: 'aidlctestqjobs' },
    { COPILOT_OAUTH_CLIENT_ID: 'other' },
    { INTENT_COPILOT_MODEL: 'auto' },
    { INTENT_GITHUB_REPOSITORIES: '[]' },
    { INTENT_GITHUB_READER_APP_ID: '123' },
    { INTENT_GITHUB_READER_KEY_ID: undefined },
    { INTENT_GITHUB_APP_KEY_ID: 'unexpected' },
    { IntentStorage: 'overridden' },
  ]) {
    faults.api = () => change;
    await assert.rejects(stage(first, 'activate'), /Dashboard launch profile/);
    assert.equal(state.row.active, null);
  }
  delete faults.api;
  faults.liveApi = true;
  await assert.rejects(stage(first, 'activate'), /stopped private/);
  assert.deepEqual(writes, []);
  faults.liveApi = false;
  faults.api = (hosts) => (hosts.size === 3 ? { INTENT_HUB_NAME: 'changed' } : {});
  await assert.rejects(stage(first, 'activate'), /Dashboard launch profile/);
  assert.equal(state.row.active, null);
  assert.equal(running.size, 0);
  delete faults.api;
  await stage(first, 'activate');
  faults.liveApi = true;
  await stage(first, 'activate');
  assert.equal(state.row.active, initial.sha256);
  faults.api = () => ({ INTENT_HUB_NAME: 'wrong' });
  await assert.rejects(stage(first, 'readiness'), /Dashboard launch profile/);
  await stage(first, 'drain');
  assert.equal(state.row.active, null);
});

test('a dashboard still pinned to the newer release blocks rollback and a retry checks the restored target', async (t) => {
  const { first, stage, candidate, state, writes } = await hosted(t, true, true);
  const second = await candidate(hash('newer'));
  const next = await stage(second, 'applications');
  const restore = () => stage(first, 'rollback', next, rollbackEnv(second));
  const approved = first.dashboard.INTENT_RELEASE_SHA256;
  first.dashboard.INTENT_RELEASE_SHA256 = next.sha256;
  await assert.rejects(restore(), /Dashboard launch profile/);
  assert.deepEqual(writes, []);
  first.dashboard.INTENT_RELEASE_SHA256 = approved;
  await restore();
  assert.equal(state.row.active, null);
  first.dashboard.INTENT_RELEASE_SHA256 = next.sha256;
  await assert.rejects(restore(), /Dashboard launch profile/);
});

test('malformed anchors, conflicting sources and forbidden settings stop before intent credentials', async (t) => {
  const { first, initial, candidate } = await hosted(t);
  const { apps } = await candidate(hash('another'));
  const { binding } = apps;
  let calls = 0;
  const publish = (extra) =>
    publishIntentRelease({
      ...apps,
      credential: {
        getToken() {
          calls++;
          throw new Error('Unexpected authentication');
        },
      },
      env: {
        ...apps.env,
        INTENT_RELEASE_FROM: initial.sha256,
        INTENT_JOURNAL_ANCHOR: JSON.stringify(initial.journal_anchor),
        INTENT_SOURCE_BINDING: JSON.stringify(first.apps.binding),
        ...extra,
      },
    });
  await assert.rejects(publish({ INTENT_JOURNAL_ANCHOR: '{}' }), /journal anchor/);
  await assert.rejects(publish({ INTENT_RELEASE_FROM: apps.approvedHash }), /intent source/);
  await assert.rejects(
    publish({
      INTENT_SOURCE_BINDING: JSON.stringify({ ...first.apps.binding, tenant_id: id(9) }),
    }),
    /release source/,
  );
  binding.settings['azure-intent-gateway'].WEBSITE_RUN_FROM_PACKAGE = '1';
  binding.pool_settings.route_sha256 = intentRouteHash(binding.settings);
  await assert.rejects(publish(), /private intent settings/);
  assert.equal(calls, 0);
});

test('offline maintenance checks historical candidates and permits artifact-free drain only', async (t) => {
  const { first, initial, writes } = await hosted(t, true, true);
  const { binding, directory } = first.apps;
  const env = {
    ...first.apps.env,
    INTENT_RELEASES_ENABLED: 'true',
    INTENT_RELEASE_BINDING: JSON.stringify(binding),
    INTENT_APPROVED_SHA256: initial.sha256,
    INTENT_RELEASE_FROM: initial.sha256,
    INTENT_CANDIDATE_REVISION: revision,
    INTENT_JOURNAL_ANCHOR: JSON.stringify(initial.journal_anchor),
    AZURE_SUBSCRIPTION_ID: binding.subscription_id,
    AZURE_TENANT_ID: binding.tenant_id,
    AZURE_CLIENT_ID: binding.client_id,
  };
  delete env.INTENT_APPROVED_NPM_SHA256;
  const run = (...args) =>
    preflightAzure(['intent', ...args], { env, head: () => assert.fail('current branch') });
  const result = await run('drain');
  assert.equal(result.candidateChecked, false);
  assert.equal(result.cloudQualified, false);
  assert.equal((await run('readiness', directory)).candidateChecked, true);
  await assert.rejects(run('activate', directory), /INTENT_ACTIVATION_ENABLED/);
  env.INTENT_ACTIVATION_ENABLED = 'true';
  assert.equal((await run('activate', directory)).applied, false);
  env.INTENT_RELEASE_FROM = hash('stale');
  await assert.rejects(run('drain'), /deployment settings/);
  assert.deepEqual(writes, []);
});

test('intent smoke requires the exact admission, peer and dashboard state without changing it', async (t) => {
  const { first, initial, stage, state, writes, faults, journal } = await hosted(t, true, true);
  const { apps } = first;
  const { binding } = apps;
  const env = {
    ...apps.env,
    INTENT_RELEASE_BINDING: JSON.stringify(binding),
    INTENT_APPROVED_SHA256: initial.sha256,
    INTENT_CANDIDATE_REVISION: apps.revision,
    INTENT_RELEASE_FROM: initial.sha256,
    INTENT_JOURNAL_ANCHOR: JSON.stringify(initial.journal_anchor),
    AZURE_TENANT_ID: binding.tenant_id,
    AZURE_CLIENT_ID: binding.client_id,
    AZURE_SUBSCRIPTION_ID: binding.subscription_id,
  };
  const run = (expected) =>
    smokeAzure(['intent', expected, apps.directory, '--live'], { ...apps, env });
  const before = journal.version;
  const isolated = isolationPool(t, 'intent', apps);
  const preview = (smokeStage, overrides) =>
    preflightAzure(['intent', smokeStage, apps.directory], {
      env: { ...env, INTENT_RELEASES_ENABLED: 'true', ...overrides },
      head: () => assert.fail('unexpected head lookup'),
    });
  for (const smokeStage of ['smoke-active', 'smoke-stopped', 'smoke-isolation']) {
    assert.equal((await preview(smokeStage)).offline, true);
    await assert.rejects(
      preview(smokeStage, { INTENT_RELEASE_FROM: 'initial' }),
      /deployment settings/,
    );
  }
  assert.equal((await run('stopped')).verified, true);
  assert.equal(isolated.probes, 0);
  const proof = await run('isolation');
  assert.deepEqual(proof.isolation, {
    version: 1,
    workerDigest: binding.worker_digest,
    copilotEgress: 'business',
  });
  assert.equal(proof.cloudQualified, false);
  assert.equal(proof.state, 'isolation');
  assert.equal(isolated.stops, 1);
  assert.equal(isolated.sessions.size, 0);
  assert.ok(!JSON.stringify(proof).includes(encodedKey));
  isolated.stopped = () => state.occupied.add(binding.pool_origin);
  await assert.rejects(run('isolation'), /intent readiness/);
  state.occupied.clear();
  isolated.stopped = undefined;
  for (const fault of ['lost', 'forwarded', 'stopFailure', 'reusable']) {
    isolated[fault] = true;
    await assert.rejects(run('isolation'), {
      message: 'Azure smoke check failed at intent readiness',
    });
    isolated[fault] = false;
    assert.equal(isolated.stops, isolated.probes);
  }
  isolated.override = { nonce: 'replayed' };
  await assert.rejects(run('isolation'), /intent readiness/);
  assert.equal(isolated.stops, 7);
  await assert.rejects(run('activate'), /Requires explicit/);
  await assert.rejects(run('active'), /admission and host state/);
  assert.deepEqual(writes, []);
  assert.equal(state.row.active, null);
  await stage(first, 'activate');
  const changes = writes.length;
  await assert.rejects(run('active'), /admission and host state/);
  faults.liveApi = true;
  await assert.rejects(run('stopped'), /admission and host state/);
  const receipt = await run('active');
  await assert.rejects(run('isolation'), /intent readiness/);
  assert.equal(isolated.probes, 7);
  assert.equal(receipt.queuesChecked, 7);
  assert.equal(receipt.poolSha256, proof.poolSha256);
  assert.equal(receipt.copilotEgress, proof.isolation.copilotEgress);
  assert.equal(receipt.workerDigest, proof.isolation.workerDigest);
  assert.equal(receipt.deploymentSha256, deploymentDigest(binding));
  assert.equal(
    receipt.dashboardRouteSha256,
    intentDashboardDigest('https://app.example.org', 'api://' + id(6) + '/access'),
  );
  assert.ok(Number.isFinite(Date.parse(receipt.verifiedAt)));
  assert.equal(receipt.sha256, initial.sha256);
  assert.equal(receipt.cloudQualified, false);
  state.depth = 1;
  await assert.rejects(run('active'), /intent readiness/);
  state.depth = 0;
  faults.duringScan = () => {
    faults.liveApi = false;
  };
  await assert.rejects(run('active'), /admission and host state/);
  assert.equal(writes.length, changes);
  assert.equal(journal.version, before);
  assert.equal(state.row.active, initial.sha256);
});
