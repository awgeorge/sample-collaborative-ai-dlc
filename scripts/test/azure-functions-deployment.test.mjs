import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { deployAzureFunctions } from '../deploy-azure-functions.mjs';

const subscription = '11111111-1111-1111-1111-111111111111';
const group = '/subscriptions/' + subscription + '/resourceGroups/aidlctest-platform';
const operation = '44444444-4444-4444-4444-444444444444';
const targets = ['azure-quorum', 'azure-broker', 'azure-api'];

async function fixture(t, { changeSite, upload, status } = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), 'quorum-release-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const binding = {
    prefix: 'aidlctest',
    subscription_id: subscription,
    tenant_id: '22222222-2222-2222-2222-222222222222',
    client_id: '33333333-3333-3333-3333-333333333333',
    sites: {},
  };
  const digests = {};
  const apps = new Map();
  for (const target of targets) {
    const name = target.replace('azure-', 'aidlctest-');
    const id = group + '/providers/Microsoft.Web/sites/' + name;
    binding.sites[target] = id;
    const identity =
      group +
      '/providers/Microsoft.ManagedIdentity/userAssignedIdentities/' +
      (target === 'azure-api' ? 'aidlctest-control' : name);
    const app = {
      id,
      identity: { type: 'UserAssigned', userAssignedIdentities: { [identity]: {} } },
      properties: {
        state: 'Stopped',
        publicNetworkAccess: 'Disabled',
        httpsOnly: true,
        defaultHostName: name + '.region.azurewebsites.net',
        enabledHostNames: [name + '.scm.region.azurewebsites.net'],
        functionAppConfig: {
          runtime: { name: 'node', version: '22' },
          deployment: {
            storage: {
              authentication: {
                type: 'UserAssignedIdentity',
                userAssignedIdentityResourceId: identity,
              },
            },
          },
        },
      },
    };
    apps.set(id, app);
    await mkdir(path.join(directory, target));
    await writeFile(path.join(directory, target, 'released-package.zip'), target);
    digests[target] = createHash('sha256').update(target).digest('hex');
  }
  const sent = [];
  const checked = new Set();
  const messages = [];
  const calls = [];
  let polls = 0;
  const options = {
    binding,
    digests,
    directory,
    env: {},
    wait: async () => {},
    log: (message) => messages.push(message),
    credential: {
      getToken: async (scope) => {
        assert.equal(scope, 'https://management.azure.com/.default');
        calls.push(scope);
        return { token: 'fixture' };
      },
    },
    fetcher: async (url, request) => {
      const { pathname, hostname, protocol, searchParams } = new URL(url);
      assert.equal(protocol, 'https:');
      assert.equal(request.redirect, 'error');
      assert.equal(request.headers.Authorization, 'Bearer fixture');
      assert.ok(request.signal instanceof AbortSignal);
      if (request.method === 'POST') {
        assert.equal(checked.size, 3);
        assert.equal(request.headers['Content-Type'], 'application/zip');
        const target = request.body.toString();
        assert.equal(
          hostname,
          target.replace('azure-', 'aidlctest-') + '.scm.region.azurewebsites.net',
        );
        assert.equal(pathname, '/api/publish');
        assert.equal(searchParams.get('remoteBuild'), 'false');
        sent.push(target);
        polls = 0;
        return upload?.() ?? Response.json(operation, { status: 202 });
      }
      assert.equal(request.method, 'GET');
      assert.equal(hostname, 'management.azure.com');
      if (pathname.includes('/deploymentStatus/')) {
        assert.equal(pathname, binding.sites[sent.at(-1)] + '/deploymentStatus/' + operation);
        polls++;
        return (
          status?.() ??
          Response.json({
            properties: {
              deploymentId: operation,
              status: polls === 1 ? 'BuildSuccessful' : 'RuntimeSuccessful',
            },
          })
        );
      }
      const app = structuredClone(apps.get(pathname));
      assert.ok(app);
      checked.add(pathname);
      changeSite?.(app, sent);
      return Response.json(app);
    },
  };
  return { options, sent, calls, messages };
}

test('preflights all sites, publishes verified bytes in order and waits for each exact operation', async (t) => {
  const { options, sent, messages } = await fixture(t);
  await deployAzureFunctions(options);
  assert.deepEqual(sent, targets);
  assert.deepEqual(
    messages.filter((line) => line.startsWith('Verified')),
    targets.map((name) => 'Verified ' + name),
  );
  assert.doesNotMatch(messages.join(' '), /fixture/);
});

test('rejects an unapproved final ZIP, swapped site IDs and missing federation before requests', async (t) => {
  const { options, calls } = await fixture(t);
  const { binding, digests } = options;
  await assert.rejects(
    deployAzureFunctions({
      ...options,
      digests: { ...digests, 'azure-api': digests['azure-quorum'] },
    }),
    /Unapproved/,
  );
  await assert.rejects(
    deployAzureFunctions({ ...options, credential: undefined }),
    /workload identity/,
  );
  binding.sites['azure-api'] = binding.sites['azure-broker'];
  await assert.rejects(deployAzureFunctions(options), /Unexpected deployment site/);
  assert.equal(calls.length, 0);
});

test('fails before any upload if the controller is live, public, redirected or bound to another identity', async (t) => {
  for (const mutation of [
    (app) => {
      app.properties.state = 'Running';
    },
    (app) => {
      app.properties.publicNetworkAccess = 'Enabled';
    },
    (app) => {
      app.properties.defaultHostName = 'outside.example.org';
    },
    (app) => {
      app.properties.enabledHostNames = ['another.scm.azurewebsites.net'];
    },
    (app) => {
      app.identity.userAssignedIdentities = {};
    },
    (app) => {
      app.properties.functionAppConfig.deployment.storage.authentication.type =
        'StorageAccountConnectionString';
    },
  ]) {
    const { options, sent } = await fixture(t, {
      changeSite(app) {
        if (app.id.endsWith('-api')) mutation(app);
      },
    });
    await assert.rejects(deployAzureFunctions(options), /stopped private Flex/);
    assert.deepEqual(sent, []);
  }
});

test('stops after the first submission on an ambiguous response, mismatched receipt, failure or activation', async (t) => {
  for (const scenario of [
    { upload: () => new Response('fixture', { status: 403 }) },
    { upload: () => new Response('https://outside.example.org', { status: 202 }) },
    {
      status: () =>
        Response.json({ properties: { deploymentId: subscription, status: 'RuntimeSuccessful' } }),
    },
    {
      status: () =>
        Response.json({ properties: { deploymentId: operation, status: 'RuntimeFailed' } }),
    },
    { status: () => new Response('fixture', { status: 404 }) },
    {
      changeSite(app, sent) {
        if (sent.length) app.properties.state = 'Running';
      },
    },
  ]) {
    const { options, sent, messages } = await fixture(t, scenario);
    await assert.rejects(
      deployAzureFunctions(options),
      /OneDeploy|deployment ID|review|Unable to verify|stopped private Flex/,
    );
    assert.deepEqual(sent, ['azure-quorum']);
    assert.doesNotMatch(messages.join(' '), /Verified|fixture|outside/);
  }
});
