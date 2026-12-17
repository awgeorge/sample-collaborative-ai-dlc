import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { publishQuorumRelease } from '../publish-quorum-release.mjs';
import { fixture, group, targets } from './helpers/azure-functions-deployment.mjs';
import { fixtureImage, hash, revision } from './helpers/quorum-release.mjs';

const login = 'aidlctestimages.azurecr.io';
const registry = group + '/providers/Microsoft.ContainerRegistry/registries/aidlctestimages';

// Exercise the real Azure content client against an in-memory registry.
async function releaseFixture(t) {
  const { options, sent, calls } = await fixture(t);
  const { directory, digests, binding } = options;
  const { manifest } = fixtureImage(directory);
  const bytes = readFileSync(path.join(directory, 'worker/blobs/sha256', manifest.digest.slice(7)));
  const content = JSON.stringify({
    version: 1,
    revision,
    worker_digest: manifest.digest,
    functions: digests,
  });
  writeFileSync(path.join(directory, 'release.json'), content);
  const name = 'aidlctestquorum' + manifest.digest.slice(7, 47);
  const poolOrigin = 'https://' + name + '.fixture.region.azurecontainerapps.io';
  const image = login + '/quorum-worker@' + manifest.digest;
  const pool = {
    provisioningState: 'Succeeded',
    poolManagementEndpoint: poolOrigin + '/',
    containerType: 'CustomContainer',
    environmentId: group + '/providers/Microsoft.App/managedEnvironments/aidlctest-quorum',
    customContainerTemplate: { containers: [{ name: 'quorum', image }] },
  };
  const properties = {
    provisioningState: 'Succeeded',
    loginServer: login,
    adminUserEnabled: false,
    anonymousPullEnabled: false,
    publicNetworkAccess: 'Disabled',
  };
  const remote = { writes: [], reads: 0, poolChecks: 0 };
  const registryTransport = {
    async sendRequest(request) {
      const { origin, pathname, searchParams } = new URL(request.url);
      assert.equal(origin, 'https://' + login);
      assert.match(pathname, /^\/v2\/quorum-worker\//);
      const response = (status, data = {}, body = {}) => ({
        request,
        status,
        headers: Object.assign(new Headers(data), { toJSON: () => data }),
        ...body,
      });
      if (request.method === 'GET') {
        remote.reads++;
        assert.equal(
          decodeURIComponent(pathname),
          '/v2/quorum-worker/manifests/' + manifest.digest,
        );
        if (!remote.bytes || remote.denied)
          return response(
            remote.denied ? 403 : 404,
            { 'content-type': 'application/json' },
            { bodyAsText: '{"errors":[]}' },
          );
        return response(
          200,
          { 'content-type': manifest.mediaType, 'docker-content-digest': manifest.digest },
          { readableStreamBody: Readable.from(remote.bytes) },
        );
      }
      remote.writes.push(request.method);
      if (pathname.includes('/manifests/')) {
        assert.equal(request.method, 'PUT');
        assert.equal(
          decodeURIComponent(pathname),
          '/v2/quorum-worker/manifests/' + manifest.digest,
        );
        assert.deepEqual(Buffer.from(request.body), bytes);
        remote.bytes = bytes;
        return response(201, { 'docker-content-digest': manifest.digest });
      }
      const location = '/v2/quorum-worker/blobs/uploads/fixture?state=1';
      if (request.method === 'POST') return response(202, { location });
      if (request.method === 'PATCH') {
        remote.blob = Buffer.from(request.body);
        return response(202, { location });
      }
      assert.equal(request.method, 'PUT');
      const digest = 'sha256:' + hash(remote.blob);
      assert.equal(searchParams.get('digest'), digest);
      return response(201, {
        'docker-content-digest': remote.wrongDigest ? manifest.digest : digest,
      });
    },
  };
  const { sites, ...publisher } = binding;
  Object.assign(publisher, { registry_id: registry, login_server: login });
  const common = {
    ...options,
    revision,
    approvedHash: hash(content),
    registryTransport,
    fetcher: async (url, request) => {
      const { pathname, origin } = new URL(url);
      if (pathname === registry || pathname.includes('/sessionPools/')) {
        assert.equal(origin, 'https://management.azure.com');
        assert.equal(request.redirect, 'error');
        assert.equal(request.method, 'GET');
        if (pathname === registry) return Response.json({ id: registry, properties });
        assert.equal(pathname, group + '/providers/Microsoft.App/sessionPools/' + name);
        remote.poolChecks++;
        return Response.json({ id: pathname, properties: pool });
      }
      return options.fetcher(url, request);
    },
  };
  const worker = { ...common, stage: 'worker', binding: publisher };
  const apps = {
    ...common,
    stage: 'applications',
    binding: { ...publisher, sites, pool_origin: poolOrigin, worker_digest: manifest.digest },
  };
  return { worker, apps, remote, properties, pool, sent, calls, image, bytes };
}

test('uploads blobs and the exact manifest once, reads back by digest and deploys only after pool verification', async (t) => {
  const { worker, apps, remote, sent, image } = await releaseFixture(t);
  const receipt = await publishQuorumRelease(worker);
  assert.equal(receipt.image, image);
  assert.equal(receipt.sha256, worker.approvedHash);
  assert.equal(remote.reads, 2);
  assert.deepEqual(remote.writes, ['POST', 'PATCH', 'PUT', 'POST', 'PATCH', 'PUT', 'PUT']);
  assert.deepEqual(sent, []);
  assert.deepEqual(await publishQuorumRelease(worker), receipt);
  await publishQuorumRelease(apps);
  assert.deepEqual(sent, targets);
  assert.equal(remote.poolChecks, 2);
  assert.equal(remote.writes.length, 7);
  assert.equal(remote.reads, 4);
});

test('rejects forged targets, substitutions and missing credentials before contacting Azure', async (t) => {
  const { worker, apps, calls } = await releaseFixture(t);
  await assert.rejects(
    publishQuorumRelease({ ...worker, approvedHash: '0'.repeat(64) }),
    /Unapproved/,
  );
  await assert.rejects(
    publishQuorumRelease({ ...worker, credential: undefined }),
    /workload identity/,
  );
  await assert.rejects(publishQuorumRelease({ ...worker, binding: apps.binding }), /dedicated/);
  worker.binding.login_server = 'other.azurecr.io';
  await assert.rejects(publishQuorumRelease(worker), /registry binding/);
  apps.binding.worker_digest = 'sha256:' + 'f'.repeat(64);
  await assert.rejects(publishQuorumRelease(apps), /approved worker/);
  assert.deepEqual(calls, []);
});

test('refuses public or password-enabled registries and failed or corrupt reads without writing', async (t) => {
  const { worker, properties, remote } = await releaseFixture(t);
  for (const key of [
    'publicNetworkAccess',
    'anonymousPullEnabled',
    'adminUserEnabled',
    'loginServer',
  ]) {
    const saved = properties[key];
    properties[key] = key === 'publicNetworkAccess' ? 'Enabled' : true;
    await assert.rejects(publishQuorumRelease(worker), /private, passwordless/);
    properties[key] = saved;
  }
  assert.equal(remote.reads, 0);
  remote.denied = true;
  await assert.rejects(publishQuorumRelease(worker), { statusCode: 403 });
  remote.denied = false;
  remote.bytes = Buffer.from('corrupted');
  await assert.rejects(publishQuorumRelease(worker), /digest/i);
  assert.deepEqual(remote.writes, []);
});

test('a rejected layer cannot publish a manifest and the app stage cannot repair a missing worker', async (t) => {
  const { worker, apps, remote, sent } = await releaseFixture(t);
  await assert.rejects(publishQuorumRelease(apps), { statusCode: 404 });
  assert.deepEqual(remote.writes, []);
  remote.wrongDigest = true;
  await assert.rejects(publishQuorumRelease(worker), /digest/i);
  assert.deepEqual(remote.writes, ['POST', 'PATCH', 'PUT']);
  assert.equal(remote.bytes, undefined);
  assert.deepEqual(sent, []);
});

test('a different deployed image blocks every Functions upload', async (t) => {
  const { apps, remote, bytes, pool, sent } = await releaseFixture(t);
  remote.bytes = bytes;
  pool.customContainerTemplate.containers[0].image = login + '/quorum-worker:latest';
  await assert.rejects(publishQuorumRelease(apps), /Live session pool/);
  assert.deepEqual(remote.writes, []);
  assert.deepEqual(sent, []);
});
