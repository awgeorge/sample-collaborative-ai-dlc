import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

export const subscription = '11111111-1111-1111-1111-111111111111';
export const group = '/subscriptions/' + subscription + '/resourceGroups/aidlctest-platform';
export const operation = '44444444-4444-4444-4444-444444444444';
export const targets = ['azure-quorum', 'azure-broker', 'azure-api'];

export async function fixture(
  t,
  { changeSite, upload, status, packageSuffix = '', targets: siteTargets = targets } = {},
) {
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
  for (const target of siteTargets) {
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
    const contents = target + packageSuffix;
    await writeFile(path.join(directory, target, 'released-package.zip'), contents);
    digests[target] = createHash('sha256').update(contents).digest('hex');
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
        assert.equal(checked.size, siteTargets.length);
        assert.equal(request.headers['Content-Type'], 'application/zip');
        const target = siteTargets.find((name) => request.body.toString() === name + packageSuffix);
        assert.ok(target, 'expected the approved package contents for this revision');
        assert.equal(
          hostname,
          target.replace('azure-', 'aidlctest-') + '.scm.region.azurewebsites.net',
        );
        assert.equal(pathname, '/api/publish');
        assert.equal(searchParams.get('remoteBuild'), 'false');
        sent.push(target);
        polls = 0;
        return upload?.(target) ?? Response.json(operation, { status: 202 });
      }
      assert.equal(request.method, 'GET');
      assert.equal(hostname, 'management.azure.com');
      if (pathname.includes('/deploymentStatus/')) {
        const target = siteTargets.find(
          (name) => pathname === binding.sites[name] + '/deploymentStatus/' + operation,
        );
        assert.ok(target, 'expected an exact site and operation');
        polls++;
        return (
          status?.(target, sent) ??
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
