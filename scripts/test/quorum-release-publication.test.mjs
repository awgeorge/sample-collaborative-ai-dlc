import { encodedKey, isolationPool } from './helpers/worker-isolation.mjs';
import { deploymentDigest, quorumDashboardDigest } from '../azure-deployment-evidence.mjs';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { mockRegistry, mockJournal } from './helpers/azure-release.mjs';
import test from 'node:test';
import { preflightAzure } from '../azure-preflight.mjs';
import { managedSites } from './helpers/quorum-activation.mjs';
import { manageQuorumDeployment } from '../quorum-lifecycle.mjs';
import { smokeAzure } from '../azure-smoke.mjs';
import { publishQuorumRelease } from '../publish-quorum-release.mjs';
import { fixture, group, targets, operation } from './helpers/azure-functions-deployment.mjs';
import { fixtureImage, hash, revision } from './helpers/quorum-release.mjs';
import {
  drainBinding,
  queueDepth,
  queueInventory,
  restoreEnvironment,
  restorePlan,
} from './helpers/quorum-restore.mjs';

const login = 'aidlctestimages.azurecr.io';
const registry = group + '/providers/Microsoft.ContainerRegistry/registries/aidlctestimages';

const journalUrl =
  'https://aidlctestobjects.blob.core.windows.net/quorum-releases/applications.json';

const releaseStorage = () => mockJournal(journalUrl);

// Exercise the real Azure content client against an in-memory registry.
async function releaseFixture(
  t,
  { journal = releaseStorage(), source = revision, ...behavior } = {},
) {
  const { options, sent, calls } = await fixture(t, { ...behavior, packageSuffix: source });
  const { directory, digests, binding } = options;
  const { manifest } = fixtureImage(directory, { source });
  const bytes = readFileSync(path.join(directory, 'worker/blobs/sha256', manifest.digest.slice(7)));
  const content = JSON.stringify({
    version: 1,
    ...(behavior.managed && { quorum_admission: 1 }),
    revision: source,
    worker_digest: manifest.digest,
    functions: digests,
  });
  writeFileSync(path.join(directory, 'release.json'), content);
  const name = 'aidlctestquorum' + manifest.digest.slice(7, 47);
  const poolOrigin = 'https://' + name + '.fixture.region.azurecontainerapps.io';
  const image = login + '/quorum-worker@' + manifest.digest;
  const pull =
    group + '/providers/Microsoft.ManagedIdentity/userAssignedIdentities/aidlctest-quorum-pull';
  const identity = { type: 'UserAssigned', userAssignedIdentities: { [pull]: {} } };
  const pool = {
    managedIdentitySettings: [{ identity: pull, lifecycle: 'None' }],
    provisioningState: 'Succeeded',
    poolManagementEndpoint: poolOrigin + '/',
    containerType: 'CustomContainer',
    poolManagementType: 'Dynamic',
    scaleConfiguration: { maxConcurrentSessions: 3, readySessionInstances: 0 },
    sessionNetworkConfiguration: { status: 'EgressDisabled' },
    environmentId: group + '/providers/Microsoft.App/managedEnvironments/aidlctest-quorum',
    customContainerTemplate: {
      registryCredentials: { server: login, identity: pull },
      containers: [
        {
          name: 'quorum',
          image,
          env: [{ name: 'QUORUM_SESSION_PUBLIC_KEY', value: 'fixture-public-key' }],
        },
      ],
    },
  };
  const properties = {
    provisioningState: 'Succeeded',
    loginServer: login,
    adminUserEnabled: false,
    anonymousPullEnabled: false,
    publicNetworkAccess: 'Disabled',
  };
  const remote = { writes: [], reads: 0, poolChecks: 0 };
  const registryTransport = mockRegistry(login, 'quorum-worker', manifest, bytes, remote);
  const { sites, ...publisher } = binding;
  Object.assign(publisher, { registry_id: registry, login_server: login });
  const common = {
    ...options,
    revision: source,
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
        return Response.json({ id: pathname, identity, properties: pool });
      }
      return options.fetcher(url, request);
    },
  };
  const worker = { ...common, stage: 'worker', binding: publisher };
  const apps = {
    ...common,
    stage: 'applications',
    binding: {
      ...publisher,
      sites,
      pool_origin: poolOrigin,
      pool_settings: {
        max_sessions: 3,
        copilot_egress: 'disabled',
        route_sha256: hash('runtime'),
        public_key_sha256: hash('fixture-public-key'),
      },
      worker_digest: manifest.digest,
      journal_url: journalUrl,
    },
    env: { QUORUM_RELEASE_FROM: 'initial' },
    journalTransport: journal,
    credential: {
      getToken: async (scope) =>
        scope[0] === 'https://storage.azure.com/.default'
          ? { token: 'fixture', expiresOnTimestamp: Date.now() + 3600000 }
          : options.credential.getToken(scope),
    },
  };
  return { worker, apps, remote, properties, pool, sent, calls, image, bytes, journal };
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

async function candidate(t, { baseline, ...options } = {}) {
  const release = await releaseFixture(t, {
    journal: baseline?.journal,
    source: baseline ? 'b'.repeat(40) : revision,
    ...options,
  });
  release.remote.bytes = release.bytes;
  if (baseline) release.apps.env.QUORUM_RELEASE_FROM = baseline.apps.approvedHash;
  release.apps.env.QUORUM_DRAIN_BINDING = JSON.stringify(drainBinding(release.apps.binding));
  return release;
}

function rollback(source, destination) {
  return guardedDeployment(source, destination, 'rollback').options;
}

test('an interrupted poll resumes exact operations without re-uploading and a lost final receipt is idempotent', async (t) => {
  let interrupted = true;
  const { apps, journal, remote, sent } = await candidate(t, {
    status(target) {
      if (target === 'azure-broker' && interrupted) throw new Error('interrupted');
    },
  });
  await assert.rejects(publishQuorumRelease(apps), /interrupted/);
  assert.equal(journal.state.current, null);
  assert.deepEqual(
    journal.state.pending.operations,
    targets.slice(0, 2).map((target) => ({ target, operation })),
  );
  await assert.rejects(publishQuorumRelease(apps), /baseline/);
  const initial = { apps, journal };
  const recover = guardedDeployment(initial, initial, 'recover').options;
  const other = await candidate(t, { journal, source: 'c'.repeat(40) });
  await assert.rejects(publishQuorumRelease({ ...other.apps, stage: 'recover' }), /exact pending/);
  assert.deepEqual(other.sent, []);
  interrupted = false;
  const result = await publishQuorumRelease(recover);
  assert.deepEqual(sent, targets);
  assert.equal(journal.state.current.sha256, apps.approvedHash);
  assert.equal(journal.state.pending, null);
  assert.equal(result.operations.length, 3);
  assert.deepEqual(await publishQuorumRelease(recover), result);
  assert.deepEqual(sent, targets);
  assert.equal(journal.writes.length, 7);
  assert.deepEqual(remote.writes, []);
  assert.doesNotMatch(
    JSON.stringify(journal.state),
    /Bearer|authorization|released-package|token/i,
  );
});

test('a changed pool after all uploads leaves recovery pending until the pinned route verifies again', async (t) => {
  let drift = true;
  const { apps, journal, sent, pool, image } = await candidate(t, {
    status(target) {
      if (drift && target === 'azure-api')
        pool.customContainerTemplate.containers[0].image = 'other';
    },
  });
  await assert.rejects(publishQuorumRelease(apps), /Live session pool/);
  assert.equal(journal.state.current, null);
  assert.equal(journal.state.pending.operations.length, 3);
  await assert.rejects(publishQuorumRelease({ ...apps, stage: 'recover' }), /Live session pool/);
  assert.equal(journal.state.current, null);
  drift = false;
  pool.customContainerTemplate.containers[0].image = image;
  const initial = { apps, journal };
  await publishQuorumRelease(guardedDeployment(initial, initial, 'recover').options);
  assert.deepEqual(sent, targets);
  assert.equal(journal.state.current.sha256, apps.approvedHash);
});

test('rollback of a completed release requires the exact predecessor, source, route and previously published worker', async (t) => {
  const first = await candidate(t);
  await publishQuorumRelease(first.apps);
  const second = await candidate(t, { baseline: first });
  const { journal, apps, sent, remote } = first;
  await publishQuorumRelease(second.apps);
  assert.equal(journal.state.previous.sha256, apps.approvedHash);
  assert.equal(journal.state.current.sha256, second.apps.approvedHash);
  const restore = rollback(second, first);
  const other = await candidate(t, { journal, source: 'c'.repeat(40) });
  await assert.rejects(publishQuorumRelease(rollback(second, other)), /Rollback requires/);
  await assert.rejects(publishQuorumRelease(rollback(other, first)), /Rollback requires/);
  await assert.rejects(publishQuorumRelease({ ...restore, stage: 'applications' }), /baseline/);
  const origin = apps.binding.pool_origin;
  apps.binding.pool_origin = origin.replace('fixture.', 'other.');
  first.pool.poolManagementEndpoint = apps.binding.pool_origin;
  await assert.rejects(publishQuorumRelease(restore), /Rollback requires/);
  apps.binding.pool_origin = origin;
  first.pool.poolManagementEndpoint = origin;
  remote.bytes = undefined;
  await assert.rejects(publishQuorumRelease(restore), { statusCode: 404 });
  assert.deepEqual(sent, targets);
  assert.deepEqual(other.sent, []);
  remote.bytes = first.bytes;
  const receipt = await publishQuorumRelease(restore);
  assert.equal(receipt.rollback, true);
  assert.equal(receipt.revision, revision);
  assert.equal(receipt.from, second.apps.approvedHash);
  assert.equal(journal.state.current.sha256, apps.approvedHash);
  assert.equal(journal.state.previous.sha256, second.apps.approvedHash);
  assert.deepEqual(await publishQuorumRelease(restore), receipt);
  assert.deepEqual(sent, [...targets, ...targets]);
  assert.deepEqual(second.sent, targets);
  assert.deepEqual(remote.writes, []);
});

test('a partial update rolls back to the last complete release and the rollback itself can resume', async (t) => {
  let interruptRestore = false;
  const first = await candidate(t, {
    status(target) {
      if (interruptRestore && target === 'azure-api') throw new Error('rollback interrupted');
    },
  });
  await publishQuorumRelease(first.apps);
  const second = await candidate(t, {
    baseline: first,
    status: () =>
      Response.json({ properties: { deploymentId: operation, status: 'RuntimeFailed' } }),
  });
  await assert.rejects(publishQuorumRelease(second.apps), /review/);
  const { journal } = first;
  assert.equal(journal.state.current.sha256, first.apps.approvedHash);
  assert.equal(journal.state.pending.sha256, second.apps.approvedHash);
  const restore = rollback(second, first);
  interruptRestore = true;
  await assert.rejects(publishQuorumRelease(restore), /rollback interrupted/);
  assert.equal(journal.state.pending.rollback, true);
  assert.equal(journal.state.pending.from, second.apps.approvedHash);
  const source = {
    sha256: second.apps.approvedHash,
    worker_digest: second.apps.binding.worker_digest,
    pool_origin: second.apps.binding.pool_origin,
    pool_settings: second.apps.binding.pool_settings,
  };
  assert.deepEqual(journal.state.pending.zip_source, source);
  await assert.rejects(publishQuorumRelease(restore), /Rollback requires/);
  await assert.rejects(publishQuorumRelease({ ...first.apps, stage: 'recover' }), /exact pending/);
  interruptRestore = false;
  const retry = guardedDeployment(second, first, 'recover');
  retry.state.busy = source.pool_origin;
  const { version } = journal;
  await assert.rejects(publishQuorumRelease(retry.options), /work remains/);
  assert.equal(journal.version, version);
  retry.state.busy = undefined;
  const result = await publishQuorumRelease(retry.options);
  assert.equal(result.rollback, true);
  assert.deepEqual(journal.state.current.zip_source, source);
  assert.equal(journal.state.pending, null);
  assert.equal(journal.state.previous, null);
  assert.equal(journal.state.current.sha256, first.apps.approvedHash);
  assert.deepEqual(first.sent, [...targets, ...targets]);
  assert.deepEqual(second.sent, ['azure-quorum']);
});

test('a displaced partial release cannot be recovered with a missing or corrupt source snapshot', async (t) => {
  const first = await candidate(t, {
    status(_, uploads) {
      if (uploads.length > targets.length) throw new Error('interrupted');
    },
  });
  await publishQuorumRelease(first.apps);
  const second = await candidate(t, {
    baseline: first,
    status() {
      throw new Error('interrupted');
    },
  });
  await assert.rejects(publishQuorumRelease(second.apps), /interrupted/);
  const options = rollback(second, first);
  await assert.rejects(publishQuorumRelease(options), /interrupted/);
  const { journal } = first;
  const { version } = journal;
  const pending = journal.state.pending;
  const snapshot = pending.zip_source;
  for (const change of [
    { sha256: first.apps.approvedHash },
    { operations: [] },
    { worker_digest: 'invalid' },
  ]) {
    pending.zip_source = { ...snapshot, ...change };
    await assert.rejects(publishQuorumRelease({ ...options, stage: 'recover' }), /Invalid Quorum/);
  }
  // A legacy journal did not commit to the missing field.
  journal.metadata.clear();
  delete pending.zip_source;
  await assert.rejects(publishQuorumRelease({ ...options, stage: 'recover' }), /ZIP drain source/);
  assert.equal(journal.version, version);
  assert.deepEqual(first.sent, [...targets, targets[0]]);
});

test('a lost upload response blocks fresh releases, recovery and rollback even on another runner', async (t) => {
  const first = await candidate(t);
  await publishQuorumRelease(first.apps);
  const second = await candidate(t, {
    baseline: first,
    upload() {
      throw new Error('lost');
    },
  });
  await assert.rejects(publishQuorumRelease(second.apps), /lost/);
  await assert.rejects(
    publishQuorumRelease(guardedDeployment(first, second, 'recover').options),
    /Unresolved/,
  );
  await assert.rejects(publishQuorumRelease(rollback(second, first)), /Unresolved/);
  await assert.rejects(publishQuorumRelease(first.apps), /baseline/);
  assert.deepEqual(first.sent, targets);
  assert.deepEqual(second.sent, ['azure-quorum']);
});

test('a conditional write arbitrates simultaneous publishers and stale recovery attempts', async (t) => {
  const { journal, apps, sent } = await candidate(t);
  const send = journal.sendRequest.bind(journal);
  const bothWriting = Promise.withResolvers();
  let writers = 0;
  journal.sendRequest = async (request) => {
    if (request.method === 'PUT') {
      if (++writers === 2) bothWriting.resolve();
      await bothWriting.promise;
    }
    return send(request);
  };
  const outcomes = await Promise.allSettled([
    publishQuorumRelease(apps),
    publishQuorumRelease(apps),
  ]);
  assert.equal(outcomes.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(outcomes.find((result) => result.status === 'rejected').reason.statusCode, 412);
  assert.deepEqual(sent, targets);
  assert.equal(journal.writes.length, 7);

  const next = await candidate(t, { journal, source: 'c'.repeat(40) });
  next.apps.env.QUORUM_RELEASE_FROM = apps.approvedHash;
  journal.sendRequest = async (request) => {
    if (request.method === 'PUT') journal.version++;
    return send(request);
  };
  await assert.rejects(publishQuorumRelease(next.apps), { statusCode: 412 });
  assert.deepEqual(next.sent, []);
  assert.equal(journal.state.current.sha256, apps.approvedHash);
});

test('missing, inaccessible or corrupt history cannot silently reset the release baseline', async (t) => {
  const { apps, sent, calls, journal } = await candidate(t);
  const wrong = { ...apps.binding, journal_url: journalUrl + '?sig=bad' };
  await assert.rejects(publishQuorumRelease({ ...apps, binding: wrong }), /journal binding/);
  await assert.rejects(publishQuorumRelease({ ...apps, env: {} }), /release source/);
  assert.deepEqual(calls, []);
  await assert.rejects(publishQuorumRelease({ ...apps, stage: 'recover' }), /exact pending/);
  await assert.rejects(publishQuorumRelease({ ...apps, stage: 'rollback' }), /Rollback requires/);
  await assert.rejects(
    publishQuorumRelease({
      ...apps,
      env: { QUORUM_RELEASE_FROM: 'f'.repeat(64) },
    }),
    /baseline/,
  );
  for (const error of [
    [403, 'AuthorizationFailure'],
    [404, 'ContainerNotFound'],
  ]) {
    journal.error = error;
    await assert.rejects(publishQuorumRelease(apps), { statusCode: error[0] });
  }
  assert.deepEqual(sent, []);
  assert.deepEqual(journal.writes, []);
  journal.error = undefined;
  await publishQuorumRelease(apps);
  const original = journal.state;
  for (const change of [
    { version: 2 },
    { scope: 'other' },
    { current: null },
    { current: { ...original.current, operations: original.current.operations.slice(1) } },
    { previous: original.current },
  ]) {
    journal.state = { ...original, ...change };
    await assert.rejects(publishQuorumRelease(apps), /Invalid/);
  }
  assert.deepEqual(sent, targets);
  assert.equal(journal.writes.length, 7);
});

test('every checkpoint commits to the ordered journal versions and exact bytes without changing the JSON format', async (t) => {
  const first = await candidate(t);
  await publishQuorumRelease(first.apps);
  const second = await candidate(t, { baseline: first });
  await publishQuorumRelease(second.apps);
  const { journal } = first;
  let parent = hash(JSON.stringify(['quorum-journal-v1', journal.state.scope]));
  assert.equal(journal.versions.size, 14);
  for (const [version, bytes] of journal.versions) {
    assert.equal(JSON.parse(bytes).version, 1);
    const sha256 = hash(bytes);
    assert.deepEqual(journal.metadata.get(version), { quorumsha256: sha256, quorumparent: parent });
    parent = hash(JSON.stringify([parent, version, sha256]));
  }
  assert.deepEqual(journal.versionReads, []);
});

test('a protected receipt permits an extension but rejects a truncated or conflicting journal', async (t) => {
  const first = await candidate(t);
  const { journal } = first;
  const initial = await publishQuorumRelease(first.apps);
  const anchor = initial.journal_anchor;
  assert.equal(anchor.version, journal.versionId);
  assert.match(anchor.chain_sha256, /^[a-f0-9]{64}$/);
  const second = await candidate(t, { baseline: first });
  const env = second.apps.env;
  for (const invalid of [
    { ...anchor, version: 'latest' },
    { ...anchor, chain_sha256: hash('different branch') },
    { ...anchor, scope: journal.state.scope },
  ]) {
    env.QUORUM_JOURNAL_ANCHOR = JSON.stringify(invalid);
    await assert.rejects(publishQuorumRelease(second.apps), /journal anchor/);
  }
  assert.deepEqual(second.sent, []);
  env.QUORUM_JOURNAL_ANCHOR = JSON.stringify(anchor);
  const later = await publishQuorumRelease(second.apps);
  assert.notDeepEqual(later.journal_anchor, anchor);
  assert.deepEqual(await publishQuorumRelease(second.apps), later);
  env.QUORUM_JOURNAL_ANCHOR = JSON.stringify(later.journal_anchor);

  // Roll storage back to a valid earlier prefix without changing its bytes.
  for (const id of journal.versions.keys()) {
    if (id > anchor.version) journal.versions.delete(id);
  }
  journal.state = JSON.parse(journal.versions.get(anchor.version));
  journal.version = journal.versions.size;
  await assert.rejects(publishQuorumRelease(second.apps), /journal anchor/);
  assert.deepEqual(second.sent, targets);
});

test('a lost version between uploads stops before the next marker and preserves the accepted ID', async (t) => {
  const { apps, sent, journal } = await candidate(t, {
    status() {
      if (journal.versions.size === 2)
        journal.versions.delete(journal.versions.keys().next().value);
    },
  });
  await assert.rejects(publishQuorumRelease(apps), /history changed/);
  assert.deepEqual(sent, [targets[0]]);
  assert.deepEqual(journal.state.pending.operations, [{ target: targets[0], operation }]);
  await assert.rejects(
    publishQuorumRelease({ ...apps, stage: 'recover' }),
    /Broken Quorum journal chain/,
  );
});

test('the runner withholds a receipt if committed metadata is missing from the final listing', async (t) => {
  const { apps, journal, sent } = await candidate(t);
  const send = journal.sendRequest.bind(journal);
  journal.sendRequest = async (request) => {
    const response = await send(request);
    if (request.method === 'PUT' && !journal.state.pending)
      journal.metadata.delete(journal.versionId);
    return response;
  };
  await assert.rejects(publishQuorumRelease(apps), /history changed/);
  assert.deepEqual(sent, targets);
  await assert.rejects(publishQuorumRelease(apps), /Broken Quorum journal chain/);
  assert.deepEqual(sent, targets);
});

test('stripped metadata in either the inventory or download cannot downgrade a linked journal', async (t) => {
  const { journal, apps, sent } = await candidate(t);
  await publishQuorumRelease(apps);
  const send = journal.sendRequest.bind(journal);
  for (const stripListing of [true, false]) {
    journal.sendRequest = async (request) => {
      const result = await send(request);
      if (stripListing && result.bodyAsText)
        result.bodyAsText = result.bodyAsText.replaceAll(/<Metadata>.*?<\/Metadata>/g, '');
      if (!stripListing) delete result.headers.toJson()['x-ms-meta-quorumparent'];
      return result;
    };
    await assert.rejects(
      publishQuorumRelease(apps),
      /Unapproved Quorum journal version or metadata/,
    );
  }
  assert.equal(journal.writes.length, 7);
  assert.deepEqual(sent, targets);
});

test('a missing checkpoint, changed metadata or unlinked successor blocks publication before the first ZIP', async (t) => {
  const first = await candidate(t);
  await publishQuorumRelease(first.apps);
  const { journal } = first;
  const second = await candidate(t, { baseline: first });
  const id = [...journal.versions.keys()][2];
  const bytes = journal.versions.get(id);
  const metadata = journal.metadata.get(id);
  journal.versions.delete(id);
  await assert.rejects(publishQuorumRelease(second.apps), /Broken Quorum journal chain/);
  journal.versions.set(id, bytes);
  for (const changed of [
    { ...metadata, quorumsha256: hash('substitution') },
    { ...metadata, quorumparent: hash('branch') },
    {},
  ]) {
    journal.metadata.set(id, changed);
    await assert.rejects(publishQuorumRelease(second.apps), /Broken Quorum journal chain/);
  }
  journal.metadata.set(id, metadata);
  const original = journal.state;
  journal.state = { ...original, current: { ...original.current, revision: 'e'.repeat(40) } };
  await assert.rejects(publishQuorumRelease(second.apps), /journal content changed/);
  journal.retain(original);
  await assert.rejects(publishQuorumRelease(second.apps), /Broken Quorum journal chain/);
  assert.equal(journal.writes.length, 7);
  assert.deepEqual(second.sent, []);
});

test('a missing live blob cannot reset a journal with retained versions to initial', async (t) => {
  const { journal, apps, sent } = await candidate(t);
  await publishQuorumRelease(apps);
  journal.state = undefined;
  await assert.rejects(publishQuorumRelease(apps), /retained history/);
  assert.equal(journal.writes.length, 7);
  assert.deepEqual(sent, targets);
});

test('missing or non-advancing write version IDs stop the publisher before submission', async (t) => {
  for (const missing of [true, false]) {
    const first = await candidate(t);
    await publishQuorumRelease(first.apps);
    const { journal } = first;
    const second = await candidate(t, { baseline: first });
    const prior = journal.versionId;
    const send = journal.sendRequest.bind(journal);
    journal.sendRequest = async (request) => {
      const response = await send(request);
      if (request.method === 'PUT')
        response.headers.toJson()['x-ms-version-id'] = missing ? undefined : prior;
      return response;
    };
    await assert.rejects(publishQuorumRelease(second.apps), /Missing Quorum journal version/);
    assert.equal(journal.state.pending.operations[0].operation, null);
    assert.deepEqual(second.sent, []);
  }
});

test('journal reads require one strong ETag and exactly the bounded byte count', async (t) => {
  const { apps, journal, sent } = await candidate(t);
  await publishQuorumRelease(apps);
  const send = journal.sendRequest.bind(journal);
  const size = Buffer.byteLength(JSON.stringify(journal.state));
  for (const [headers, error] of [
    [{ etag: ' * ' }, /journal metadata/],
    [{ etag: 'W/"old"' }, /journal metadata/],
    [{ etag: '"one", "two"' }, /journal metadata/],
    [{ 'content-length': '16385' }, /journal metadata/],
    [{ 'content-length': String(size - 1) }, /Oversized|Data corruption/],
    [{ 'content-length': String(size + 1) }, /Incomplete|Data corruption/],
  ]) {
    journal.sendRequest = async (request) => {
      const result = await send(request);
      Object.assign(result.headers.toJson(), headers);
      return result;
    };
    await assert.rejects(publishQuorumRelease(apps), error);
  }
  assert.equal(journal.version, 7);
  assert.deepEqual(sent, targets);
});

test('a missing conditional write acknowledgement stops before submitting the ZIP', async (t) => {
  const { apps, journal, sent } = await candidate(t);
  const send = journal.sendRequest.bind(journal);
  journal.sendRequest = async (request) => {
    const response = await send(request);
    if (request.method === 'PUT') response.headers.toJson().etag = ' * ';
    return response;
  };
  await assert.rejects(publishQuorumRelease(apps), /Missing Quorum journal version/);
  assert.equal(journal.state.pending.operations[0].operation, null);
  assert.deepEqual(sent, []);
});

test('a late activation prevents committing a receipt even after all three operations succeeded', async (t) => {
  const { journal, apps, sent } = await candidate(t, {
    changeSite(site, uploads) {
      if (uploads.length === 3 && site.id.endsWith('-quorum')) site.properties.state = 'Running';
    },
  });
  await assert.rejects(publishQuorumRelease(apps), /stopped private Flex/);
  assert.deepEqual(sent, targets);
  assert.equal(journal.state.current, null);
  assert.equal(journal.state.pending.operations.length, 3);
  const initial = { apps, journal };
  await assert.rejects(
    publishQuorumRelease(guardedDeployment(initial, initial, 'recover').options),
    /stopped private Flex/,
  );
  assert.deepEqual(sent, targets);
});

test('read-only receipt replay cannot report a release superseded during its checks', async (t) => {
  let changed = false;
  const { journal, apps, sent } = await candidate(t, {
    status(target) {
      if (changed && target === 'azure-api') journal.version++;
    },
  });
  await publishQuorumRelease(apps);
  changed = true;
  await assert.rejects(publishQuorumRelease(apps), /changed during verification/);
  assert.equal(journal.writes.length, 7);
  assert.deepEqual(sent, targets);
});

test('pinned pool settings reject live capacity, egress and dispatch changes', async (t) => {
  const { apps, journal, pool, sent } = await candidate(t);
  pool.scaleConfiguration.maxConcurrentSessions = 4;
  await assert.rejects(publishQuorumRelease(apps), /capacity or egress/);
  pool.scaleConfiguration.maxConcurrentSessions = 3;
  pool.sessionNetworkConfiguration.status = 'EgressEnabled';
  await assert.rejects(publishQuorumRelease(apps), /capacity or egress/);
  assert.deepEqual(sent, []);
  pool.sessionNetworkConfiguration.status = 'EgressDisabled';
  await publishQuorumRelease(apps);
  assert.deepEqual(journal.state.current.pool_settings, apps.binding.pool_settings);
  apps.binding.pool_settings.route_sha256 = hash('different hub');
  await assert.rejects(publishQuorumRelease({ ...apps, stage: 'recover' }), /exact pending/);
  delete apps.binding.pool_settings;
  await assert.rejects(publishQuorumRelease({ ...apps, stage: 'recover' }), /exact pending/);
  assert.deepEqual(sent, targets);
});

test('old deployment bindings and journal entries still support ZIP recovery', async (t) => {
  const { apps, journal, sent } = await candidate(t);
  delete apps.binding.pool_settings;
  const receipt = await publishQuorumRelease(apps);
  assert.equal(journal.state.current.pool_settings, undefined);
  assert.deepEqual(await publishQuorumRelease(apps), receipt);
  const initial = { apps, journal };
  const { options, state } = guardedDeployment(initial, initial, 'recover');
  const { version } = journal;
  state.counts.dispatches = 1;
  await assert.rejects(publishQuorumRelease(options), /work remains/);
  state.counts.dispatches = 0;
  assert.deepEqual(await publishQuorumRelease(options), { ...receipt, stage: 'recover' });
  assert.deepEqual(state.sessions, [apps.binding.pool_origin, apps.binding.pool_origin]);
  assert.equal(journal.version, version);
  assert.deepEqual(sent, targets);
});

// Drive both SDKs, the Terraform boundary, and the stopped-site deployer from
// the same simulated release. Only a pool switch starts on the source binding.
function guardedDeployment(source, destination, stage = 'restore') {
  const restore = stage === 'restore';
  const from = source.apps.binding;
  const target = destination.apps.binding;
  const verifier = drainBinding(from);
  const state = {
    counts: { edits: 0, signals: 0, dispatches: 0 },
    active: restore ? from : target,
    sessions: [],
    commands: [],
    reads: [],
    uploads: [],
  };
  const options = {
    ...destination.apps,
    stage,
    binding: restore ? from : target,
    drainCredential: { getToken: async () => ({ token: 'drain-fixture' }) },
    drainDatabase: async (_, __, work) => work(async () => state.counts),
    env: {
      ...(restore
        ? { ...restoreEnvironment(from, target), QUORUM_POOL_RESTORE_ENABLED: 'true' }
        : {}),
      QUORUM_DRAIN_BINDING: JSON.stringify(verifier),
      QUORUM_RELEASE_FROM: source === destination ? 'initial' : source.apps.approvedHash,
    },
    getAssertion: async () => 'fixture-oidc',
    terraformExecutor: async (_, [command, , output]) => {
      assert.ok(restore, 'ZIP-only deployment cannot invoke Terraform');
      state.commands.push(command);
      if (command === 'show') {
        const plan = restorePlan(from, target, state.active);
        state.onPlan?.(plan);
        return { stdout: JSON.stringify(plan) };
      }
      if (command === 'apply') {
        assert.deepEqual(source.journal.state.pending.operations, []);
        assert.equal(source.journal.state.pending.sha256, destination.apps.approvedHash);
        state.active = target;
        state.onApply?.();
      }
      if (command === 'output' && output === 'quorum_drain')
        return { stdout: JSON.stringify(state.outputVerifier ?? verifier) };
      return { stdout: JSON.stringify(state.active) };
    },
    fetcher: async (url, request) => {
      const { pathname, hostname } = new URL(url);
      if (pathname.endsWith('/queueServices/default/queues'))
        return Response.json(queueInventory(verifier));
      if (hostname === verifier.storage_account + '.queue.core.windows.net')
        return queueDepth(state.messages?.(pathname) ?? 0);
      if (hostname === verifier.storage_account + '.table.core.windows.net')
        return Response.json({ value: state.instances ?? [] });
      if (pathname === '/.management/listSessions') {
        const origin = new URL(url).origin;
        state.sessions.push(origin);
        const value = state.busy === origin ? [{ identifier: 'private-session' }] : [];
        return Response.json({ value, count: value.length, nextLink: null });
      }
      if (pathname.endsWith('/sessionPools/' + new URL(from.pool_origin).hostname.split('.')[0]))
        return source.apps.fetcher(url, request);
      if (pathname.endsWith('/config/appsettings/list')) {
        assert.equal(hostname, 'management.azure.com');
        assert.equal(request.method, 'POST');
        const app = pathname.split('/').at(-4);
        state.reads.push(app);
        const api = app === 'aidlctest-api';
        return Response.json({
          properties: {
            AZURE_QUORUM_ENABLED: 'false',
            AZURE_POSTGRES_URL:
              'postgres://aidlctest-' +
              (api ? 'control' : 'quorum') +
              '@' +
              verifier.database_host +
              '/aidlc',
            ...(api
              ? {
                  AzureFunctionsJobHost__extensions__durableTask__hubName: verifier.hub_name,
                  AzureFunctionsJobHost__extensions__durableTask__storageProvider__partitionCount:
                    state.partitions,
                  AzureFunctionsJobHost__extensions__durableTask__storageProvider__connectionName:
                    'QuorumStorage',
                  QuorumStorage__credential: 'managedidentity',
                  AZURE_CONTROL_CLIENT_ID: 'fixture-control',
                  QuorumStorage__clientId: 'fixture-control',
                  AzureFunctionsJobHost__extensions__durableTask__storageProvider__type:
                    state.provider,
                  QuorumStorage__blobServiceUri:
                    'https://' + verifier.storage_account + '.blob.core.windows.net/',
                  QuorumStorage__queueServiceUri:
                    'https://' + verifier.storage_account + '.queue.core.windows.net/',
                  QuorumStorage__tableServiceUri:
                    'https://' + verifier.storage_account + '.table.core.windows.net/',
                }
              : {
                  QUORUM_HUB_NAME: state.hub ?? verifier.hub_name,
                  QUORUM_STORAGE_ACCOUNT: verifier.storage_account,
                }),
            QUORUM_SESSION_POOL_ORIGIN:
              app === state.wrongRoute ? from.pool_origin : state.active.pool_origin,
          },
        });
      }
      if (request.method === 'POST') {
        assert.equal(state.active, target);
        state.uploads.push(hostname);
      }
      return destination.apps.fetcher(url, request);
    },
  };
  return { options, state };
}

const displacedId = '55555555-5555-5555-5555-555555555555';
const rollbackId = '66666666-6666-6666-6666-666666666666';
const retriedId = '77777777-7777-7777-7777-777777777777';

// Version 1 before zip_source: B was only pending when a rollback to A
// replaced it. The two attempts have distinct, site-scoped operation IDs.
async function legacyRollback(
  t,
  { complete = false, settings = true, sourceSettings = settings, forwardCount = 1, retry } = {},
) {
  const first = await candidate(t);
  if (!settings) delete first.apps.binding.pool_settings;
  await publishQuorumRelease(first.apps);
  const second = await candidate(t, { baseline: first });
  const { journal } = first;
  const { current } = journal.state;
  // These versions predate linked checkpoint metadata.
  journal.metadata.clear();
  journal.lists.length = 0;
  const worker = {
    sha256: second.apps.approvedHash,
    worker_digest: second.apps.binding.worker_digest,
    pool_origin: second.apps.binding.pool_origin,
    ...(sourceSettings && { pool_settings: second.apps.binding.pool_settings }),
  };
  const source = {
    ...worker,
    revision: second.apps.revision,
    from: current.sha256,
    rollback: false,
    operations: targets
      .slice(0, forwardCount)
      .map((target) => ({ target, operation: displacedId })),
  };
  const baseline = journal.versionId;
  function retainAttempt(record, kind) {
    const prefix = [];
    for (const entry of record.operations) {
      const operations = [...prefix, { ...entry, operation: null }];
      const marker = { ...journal.state, pending: { ...record, operations } };
      journal.retain(marker);
      if (retry === kind && entry === record.operations.at(-1)) {
        const failed = [...prefix, { ...entry, operation: retriedId }];
        journal.retain({ ...journal.state, pending: { ...record, operations: failed } });
        journal.retain(marker);
      }
      prefix.push(entry);
      journal.retain({ ...journal.state, pending: { ...record, operations: [...prefix] } });
    }
    return journal.versionId;
  }
  const prior = retainAttempt(source, 'forward');
  const attempt = {
    ...current,
    from: source.sha256,
    rollback: true,
    operations: (complete ? targets : targets.slice(0, 1)).map((target) => ({
      target,
      operation: rollbackId,
    })),
  };
  retainAttempt(attempt, 'rollback');
  if (complete) journal.retain({ ...journal.state, current: attempt, pending: null });
  const live = journal.versionId;
  const versions = [...journal.versions].filter(([id]) => id >= baseline);
  const pins = {
    source_version: prior,
    source_sha256: hash(journal.versions.get(prior)),
    journal_version: live,
    journal_sha256: hash(journal.versions.get(live)),
    history_sha256: hash(
      JSON.stringify([
        'quorum-reconciliation-v1',
        journal.state.scope,
        versions.map(([id, bytes]) => [id, hash(bytes)]),
      ]),
    ),
  };
  const { options, state } = guardedDeployment(second, first, 'reconcile');
  options.env.QUORUM_JOURNAL_RECONCILIATION = JSON.stringify(pins);
  const fetcher = options.fetcher;
  state.probes = [];
  options.fetcher = async (url, request) => {
    const { pathname } = new URL(url);
    const id = pathname.split('/').at(-1);
    if ([displacedId, rollbackId, retriedId].includes(id)) {
      assert.equal(request.method, 'GET');
      const site = targets.find(
        (name) => pathname === first.apps.binding.sites[name] + '/deploymentStatus/' + id,
      );
      assert.ok(site);
      state.probes.push([site, id]);
      return Response.json({
        properties: {
          deploymentId: id,
          status: 'RuntimeSuccessful',
          ...state.status?.(site, id),
        },
      });
    }
    return fetcher(url, request);
  };
  return { first, second, journal, pins, options, state, worker, baseline };
}

test('history selects the last forward checkpoint and supplies reviewable pins without writing', async (t) => {
  for (const complete of [false, true]) {
    const { journal, options, pins, state, first } = await legacyRollback(t, {
      complete,
      forwardCount: 2,
    });
    delete options.env.QUORUM_JOURNAL_RECONCILIATION;
    const before = structuredClone(journal.state);
    const result = await publishQuorumRelease({ ...options, stage: 'history' });
    assert.equal(result.historyVerified, true);
    assert.equal(result.pending, !complete);
    assert.equal(result.versionsChecked, complete ? 12 : 7);
    assert.deepEqual(result.reconciliation, pins);
    assert.doesNotMatch(JSON.stringify(result), /pool_origin|operations|token|credential|scope/i);
    assert.equal(journal.versionId, pins.journal_version);
    assert.deepEqual(journal.state, before);
    assert.deepEqual(first.remote.writes, []);
    assert.deepEqual(state.commands, []);
    assert.deepEqual(state.uploads, []);
    await assert.rejects(publishQuorumRelease(options), /protected Quorum journal/);

    options.env.QUORUM_JOURNAL_RECONCILIATION = JSON.stringify(result.reconciliation);
    await publishQuorumRelease({ ...options, stage: 'history' });
    assert.equal(journal.versionId, pins.journal_version);
    const repair = await publishQuorumRelease(options);
    assert.equal(repair.reconciled, true);
    assert.equal(repair.source_version, pins.source_version);
    assert.equal(repair.versionsChecked, result.versionsChecked);
    assert.deepEqual(state.uploads, []);
  }
});

test('history withholds approval values on an unresolved attempt, active work or late ETag change', async (t) => {
  const { journal, options, state } = await legacyRollback(t);
  const history = { ...options, stage: 'history' };
  const count = journal.writes.length;
  state.status = () => ({ status: 'RuntimeStarting' });
  await assert.rejects(publishQuorumRelease(history), /Outstanding OneDeploy/);
  state.status = undefined;
  state.counts.dispatches = 1;
  await assert.rejects(publishQuorumRelease(history), /work remains/);
  state.counts.dispatches = 0;
  const send = journal.sendRequest.bind(journal);
  journal.sendRequest = async (request) => {
    if (request.method === 'HEAD') journal.version++;
    return send(request);
  };
  await assert.rejects(publishQuorumRelease(history), /changed during verification/);
  assert.equal(journal.writes.length, count);
  assert.deepEqual(state.uploads, []);
});

test('reconciliation restores only the displaced worker and recovery submits only missing ZIPs', async (t) => {
  const { first, journal, pins, options, state, worker, baseline } = await legacyRollback(t);
  const expected = structuredClone(journal.state);
  expected.pending.zip_source = worker;
  const { version } = journal;
  const result = await publishQuorumRelease(options);
  assert.equal(result.reconciled, true);
  assert.equal(result.pending, true);
  assert.equal(journal.version, version + 1);
  assert.deepEqual(journal.state, expected);
  assert.equal(journal.versionReads.length, 4);
  assert.equal(journal.versionReads[1], pins.source_version);
  assert.equal(journal.versionReads.at(-1), baseline);
  assert.deepEqual(state.probes, [
    [targets[0], displacedId],
    [targets[0], rollbackId],
  ]);
  assert.deepEqual(state.commands, []);
  assert.deepEqual(state.uploads, []);
  assert.deepEqual(first.remote.writes, []);
  assert.deepEqual(
    new Set(state.sessions),
    new Set([worker.pool_origin, first.apps.binding.pool_origin]),
  );

  delete options.env.QUORUM_JOURNAL_RECONCILIATION;
  await publishQuorumRelease({ ...options, stage: 'recover' });
  assert.deepEqual(first.sent, [...targets, ...targets.slice(1)]);
  assert.deepEqual(journal.state.current.zip_source, worker);
  assert.deepEqual(journal.state.current.operations[0], expected.pending.operations[0]);
  assert.equal(journal.state.pending, null);
});

test('reconciliation of a completed legacy rollback survives a lost write response without inventing pool settings', async (t) => {
  const { journal, pins, options, state, worker } = await legacyRollback(t, {
    complete: true,
    settings: false,
  });
  const expected = structuredClone(journal.state);
  expected.current.zip_source = worker;
  const { version } = journal;
  const send = journal.sendRequest.bind(journal);
  journal.sendRequest = async (request) => {
    const result = await send(request);
    if (request.method === 'PUT') throw new Error('lost acknowledgement');
    return result;
  };
  await assert.rejects(publishQuorumRelease(options), /lost acknowledgement/);
  assert.deepEqual(journal.state, expected);
  const replay = await publishQuorumRelease(options);
  assert.equal(replay.pending, false);
  assert.equal(journal.versionReads.filter((id) => id === pins.source_version).length, 2);
  assert.equal(journal.versionReads.filter((id) => id === pins.journal_version).length, 1);
  await publishQuorumRelease({ ...options, stage: 'recover' });
  assert.equal(journal.version, version + 1);
  assert.deepEqual(state.uploads, []);
  assert.deepEqual(state.commands, []);
});

test('a refreshed destination binding cannot bypass the displaced route on legacy receipt replay', async (t) => {
  const { journal, options, state, worker } = await legacyRollback(t, {
    complete: true,
    settings: false,
    sourceSettings: true,
  });
  options.binding.pool_settings = { ...worker.pool_settings };
  await publishQuorumRelease(options);
  const { version } = journal;
  options.binding.pool_settings.route_sha256 = hash('different runtime');
  await assert.rejects(publishQuorumRelease({ ...options, stage: 'recover' }), /ZIP drain source/);
  assert.equal(journal.version, version);
  assert.deepEqual(state.uploads, []);
});

test('reconciliation requires protected, ordered Blob versions and exact original bytes', async (t) => {
  const { journal, pins, options, state } = await legacyRollback(t);
  const { version } = journal;
  const check = (approval) =>
    publishQuorumRelease({
      ...options,
      env: { ...options.env, QUORUM_JOURNAL_RECONCILIATION: JSON.stringify(approval) },
    });
  for (const change of [
    { source_version: undefined },
    { history_sha256: undefined },
    { history_sha256: 'bad' },
    { source_version: pins.journal_version },
    { source_version: pins.source_version + '&snapshot=other' },
    { journal_version: '2026-02-31T00:00:00.0000000Z' },
    { pool_origin: options.binding.pool_origin },
    { operation: rollbackId },
    { journal_sha256: 'bad' },
  ])
    await assert.rejects(check({ ...pins, ...change }), /protected Quorum journal/);
  await assert.rejects(check(undefined), /protected Quorum journal/);
  await assert.rejects(
    check({ ...pins, journal_sha256: hash('wrong') }),
    /Unapproved Quorum journal/,
  );
  assert.deepEqual(journal.versionReads, []);
  const bytes = journal.versions.get(pins.source_version);
  journal.versions.set(pins.source_version, Buffer.concat([bytes, Buffer.from('\n')]));
  await assert.rejects(check(pins), /Unapproved Quorum journal/);
  journal.versions.delete(pins.source_version);
  await assert.rejects(check(pins), /Unapproved Quorum journal/);
  assert.equal(journal.version, version);
  assert.deepEqual(state.probes, []);
  assert.deepEqual(state.uploads, []);
});

test('approved hashes cannot authorize unrelated, ambiguous or already retained history', async (t) => {
  const { journal, pins, options, state, worker } = await legacyRollback(t);
  const { version } = journal;
  const prior = JSON.parse(journal.versions.get(pins.source_version));
  const legacy = journal.state;
  async function reject(before, live, error) {
    journal.state = live;
    const bytes = Buffer.from(JSON.stringify(before));
    journal.versions.set(pins.source_version, bytes);
    options.env.QUORUM_JOURNAL_RECONCILIATION = JSON.stringify({
      ...pins,
      source_sha256: hash(bytes),
      journal_sha256: hash(JSON.stringify(journal.state)),
    });
    await assert.rejects(publishQuorumRelease(options), error);
  }
  const source = (change) => ({ ...prior, pending: { ...prior.pending, ...change } });
  const attempt = (change) => ({ ...legacy, pending: { ...legacy.pending, ...change } });
  const operations = (id) => [{ target: targets[0], operation: id }];
  await reject({ ...prior, scope: 'other' }, legacy, /Invalid Quorum release journal/);
  await reject(source({ sha256: hash('other') }), legacy, /Inconsistent displaced/);
  const changed = structuredClone(prior);
  changed.current.operations[0].operation = displacedId;
  await reject(changed, legacy, /Inconsistent displaced/);
  const pool_settings = { ...worker.pool_settings, route_sha256: hash('other') };
  await reject(source({ pool_settings }), legacy, /ZIP drain source/);
  await reject(source({ operations: operations(null) }), legacy, /Unresolved/);
  await reject(prior, attempt({ operations: operations(null) }), /Unresolved/);
  await reject(prior, attempt({ operations: operations(displacedId) }), /Reused OneDeploy/);
  await reject(source({ operations: operations(operation) }), legacy, /Reused OneDeploy/);
  await reject(prior, attempt({ zip_source: worker }), /legacy ZIP rollback/);
  await reject(prior, attempt({ restore_source: hash('terraform') }), /legacy ZIP rollback/);
  await reject(prior, { ...legacy, pending: null }, /legacy ZIP rollback/);
  assert.equal(journal.version, version);
  assert.deepEqual(state.probes, []);
  assert.deepEqual(state.uploads, []);
});

test('reconciliation checks terminal status on both sides and never resubmits failed tails', async (t) => {
  const { journal, options, state } = await legacyRollback(t);
  const { version } = journal;
  for (const operationId of [displacedId, rollbackId]) {
    state.status = (_, id) => id === operationId && { status: 'BuildSuccessful' };
    await assert.rejects(publishQuorumRelease(options), /Outstanding OneDeploy/);
    state.status = (_, id) => id === operationId && { deploymentId: operation };
    await assert.rejects(publishQuorumRelease(options), /Mismatched deployment ID/);
  }
  assert.equal(journal.version, version);
  state.status = () => ({ status: 'RuntimeFailed' });
  await publishQuorumRelease(options);
  assert.equal(journal.state.pending.operations[0].operation, rollbackId);
  assert.deepEqual(state.uploads, []);
  const complete = await legacyRollback(t, { complete: true });
  complete.state.status = (site) => site === 'azure-api' && { status: 'BuildFailed' };
  await assert.rejects(publishQuorumRelease(complete.options), /Inconsistent deployment history/);
  assert.equal(complete.journal.state.current.zip_source, undefined);
  assert.deepEqual(complete.state.uploads, []);
});

test('reconciliation refuses absent or substituted version headers and denied historical reads', async (t) => {
  const { journal, pins, options, state } = await legacyRollback(t);
  const { version } = journal;
  const send = journal.sendRequest.bind(journal);
  for (const fault of ['unversioned', 'substituted', 'denied']) {
    journal.sendRequest = async (request) => {
      const historical = new URL(request.url).searchParams.has('versionid');
      if (historical && fault === 'denied') journal.error = [403, 'AuthorizationFailure'];
      const result = await send(request);
      if (fault === 'unversioned') delete result.headers.toJson()['x-ms-version-id'];
      if (historical && fault === 'substituted')
        result.headers.toJson()['x-ms-version-id'] = pins.journal_version;
      return result;
    };
    await assert.rejects(
      publishQuorumRelease(options),
      fault === 'denied' ? { statusCode: 403 } : /Stale Quorum journal|Unapproved Quorum journal/,
    );
  }
  assert.equal(journal.version, version);
  assert.deepEqual(state.probes, []);
  assert.deepEqual(state.uploads, []);
});

test('reconciliation checks both pools, destination routes and a fresh drain even on replay', async (t) => {
  const { journal, options, second, worker, state } = await legacyRollback(t);
  const { version } = journal;
  const env = { ...options.env, QUORUM_DRAIN_BINDING: undefined };
  await assert.rejects(publishQuorumRelease({ ...options, env }), /ZIP drain verifier/);
  second.pool.scaleConfiguration.maxConcurrentSessions++;
  await assert.rejects(publishQuorumRelease(options), /capacity or egress/);
  second.pool.scaleConfiguration.maxConcurrentSessions--;
  state.wrongRoute = 'aidlctest-api';
  await assert.rejects(publishQuorumRelease(options), /Unverified restored route/);
  state.wrongRoute = undefined;
  assert.deepEqual(state.sessions, []);
  for (const origin of [worker.pool_origin, options.binding.pool_origin]) {
    state.busy = origin;
    await assert.rejects(publishQuorumRelease(options), /work remains/);
  }
  state.busy = undefined;
  state.sessions.length = 0;
  state.messages = () => (state.sessions.length ? 1 : 0);
  await assert.rejects(publishQuorumRelease(options), /work remains/);
  assert.equal(journal.version, version);
  state.messages = undefined;
  await publishQuorumRelease(options);
  state.counts.signals = 1;
  await assert.rejects(publishQuorumRelease(options), /work remains/);
  assert.equal(journal.version, version + 1);
  assert.deepEqual(state.uploads, []);
});

test('the journal inventory follows opaque markers, orders versions and excludes prefix siblings', async (t) => {
  const { journal, options } = await legacyRollback(t);
  journal.listPage = (items, marker) =>
    marker
      ? { items: items.slice(0, -1).toReversed() }
      : {
          items: [items.at(-1), { ...items.at(-1), name: 'applications.json.backup' }],
          next: 'older+/=',
        };
  await publishQuorumRelease(options);
  assert.deepEqual(journal.lists, ['', 'older+/=', '', 'older+/=', '', 'older+/=']);
});

test('denied, ambiguous, deleted or incomplete history never permits a repair', async (t) => {
  const { journal, options, state } = await legacyRollback(t);
  const { version } = journal;
  for (const listPage of [
    () => ({ denied: true }),
    (items) => ({ items: items.slice(0, -1) }),
    (items) => ({ items: [...items, items.at(-1)] }),
    (items) => ({ items: [...items, { ...items[0], name: 'unrelated' }] }),
    (items) => ({ items: [...items, { ...items[0], id: 'bad' }] }),
    (items) => ({ items: items.map((item) => ({ ...item, current: true })) }),
    (items) => ({ items: items.map((item) => ({ ...item, deleted: !item.current })) }),
    (items) => ({ items: [items.at(-1)], next: 'same' }),
    (items) => ({ items, next: 'x'.repeat(4097) }),
  ]) {
    journal.listPage = listPage;
    await assert.rejects(publishQuorumRelease(options), /AuthorizationFailure|Quorum journal/);
  }
  assert.equal(journal.version, version);
  assert.deepEqual(state.probes, []);
  assert.deepEqual(state.uploads, []);
});

test('history bounds both listing and version reads without falling back to partial evidence', async (t) => {
  const { journal, options, state } = await legacyRollback(t);
  const history = { ...options, stage: 'history' };
  assert.deepEqual(journal.lists, []);
  journal.listPage = (items) => ({
    items: [{ ...items[0], name: 'applications.json.other' }],
    next: String(journal.lists.length),
  });
  await assert.rejects(publishQuorumRelease(history), /incomplete Quorum journal listing/);
  assert.equal(journal.lists.length, 64);
  assert.deepEqual(journal.versionReads, []);
  journal.listPage = undefined;
  for (let i = 0; i < 70; i++) journal.retain(journal.state);
  await assert.rejects(publishQuorumRelease(history), /excessive Quorum journal history/);
  assert.equal(journal.versionReads.length, 63);
  assert.deepEqual(state.probes, []);
  assert.deepEqual(state.uploads, []);
});

test('removal of history during drain invalidates the repair even with an unchanged live ETag', async (t) => {
  const { journal, options, state, pins } = await legacyRollback(t);
  const { version } = journal;
  state.messages = () => {
    journal.versions.delete(pins.source_version);
    return 0;
  };
  await assert.rejects(publishQuorumRelease(options), /history changed/);
  assert.equal(journal.version, version);
  assert.deepEqual(state.uploads, []);
});

test('a valid older source cannot conceal a later submission to the same release', async (t) => {
  const { journal, pins, options, state } = await legacyRollback(t, { forwardCount: 2 });
  const ids = [...journal.versions.keys()];
  const earlier = ids[ids.indexOf(pins.source_version) - 2];
  options.env.QUORUM_JOURNAL_RECONCILIATION = JSON.stringify({
    ...pins,
    source_version: earlier,
    source_sha256: hash(journal.versions.get(earlier)),
  });
  await assert.rejects(publishQuorumRelease(options), /Unapproved Quorum journal source/);
  assert.deepEqual(state.probes, []);
  assert.equal(journal.versionId, pins.journal_version);
  options.env.QUORUM_JOURNAL_RECONCILIATION = JSON.stringify(pins);
  await publishQuorumRelease(options);
  assert.deepEqual(state.probes, [
    [targets[0], displacedId],
    [targets[1], displacedId],
    [targets[0], rollbackId],
  ]);
});

test('missing markers, rewritten prefixes and substituted workers invalidate the checkpoint sequence', async (t) => {
  const { journal, pins, options, state, baseline } = await legacyRollback(t, {
    complete: true,
    forwardCount: 2,
  });
  const ids = [...journal.versions.keys()];
  const sourceIndex = ids.indexOf(pins.source_version);
  const saved = journal.versions;
  for (const id of [baseline, ids[sourceIndex - 1], ids[sourceIndex + 1], ids.at(-2)]) {
    journal.versions = new Map(saved);
    journal.versions.delete(id);
    await assert.rejects(publishQuorumRelease(options), /Quorum journal|displaced Quorum/);
  }
  for (const index of [sourceIndex - 1, sourceIndex + 1, ids.length - 2]) {
    journal.versions = new Map(saved);
    const id = ids[index];
    const changed = JSON.parse(saved.get(id));
    if (index === sourceIndex - 1) changed.pending.worker_digest = 'sha256:' + hash('other');
    else changed.pending.operations[0].operation = retriedId;
    journal.versions.set(id, Buffer.from(JSON.stringify(changed)));
    await assert.rejects(publishQuorumRelease(options), /Quorum journal checkpoints/);
  }
  assert.equal(journal.versionId, pins.journal_version);
  assert.deepEqual(state.probes, []);
  assert.deepEqual(state.uploads, []);
});

test('only provider-confirmed failures may disappear from the two final operation lists', async (t) => {
  for (const retry of ['forward', 'rollback']) {
    const { journal, pins, options, state } = await legacyRollback(t, {
      complete: true,
      forwardCount: 2,
      retry,
    });
    await assert.rejects(publishQuorumRelease(options), /Unverified OneDeploy retry/);
    const target = retry === 'forward' ? targets[1] : targets[2];
    assert.deepEqual(state.probes, [[target, retriedId]]);
    state.status = (_, id) => id === retriedId && { status: 'BuildInProgress' };
    await assert.rejects(publishQuorumRelease(options), /Outstanding OneDeploy/);
    assert.equal(journal.versionId, pins.journal_version);
    state.status = (_, id) => id === retriedId && { status: 'RuntimeFailed' };
    await publishQuorumRelease(options);
    assert.ok(journal.state.current.zip_source);
    assert.deepEqual(state.uploads, []);
  }
});

test('a complete retry pair cannot disappear after review even if both approved endpoints still match', async (t) => {
  for (const retry of ['forward', 'rollback']) {
    const { journal, options, state, pins } = await legacyRollback(t, { retry, complete: true });
    state.status = (_, id) => id === retriedId && { status: 'BuildFailed' };
    const history = { ...options, stage: 'history' };
    const original = await publishQuorumRelease(history);
    const ids = [...journal.versions.keys()];
    const failed = ids.findIndex((id) => journal.versions.get(id).includes(retriedId));
    assert.ok(failed > 0);
    journal.versions.delete(ids[failed - 1]);
    journal.versions.delete(ids[failed]);
    const changed = await publishQuorumRelease(history);
    assert.equal(changed.versionsChecked, original.versionsChecked - 2);
    assert.notEqual(changed.reconciliation.history_sha256, pins.history_sha256);
    assert.deepEqual(changed.reconciliation, {
      ...pins,
      history_sha256: changed.reconciliation.history_sha256,
    });
    await assert.rejects(publishQuorumRelease(options), /history digest/);
    assert.equal(journal.versionId, pins.journal_version);
    assert.deepEqual(state.uploads, []);
  }
});

test('the approved history covers raw intermediate bytes, including on repair replay', async (t) => {
  const { journal, pins, options, state } = await legacyRollback(t);
  const ids = [...journal.versions.keys()];
  const marker = ids[ids.indexOf(pins.source_version) + 1];
  const original = journal.versions.get(marker);
  const changed = Buffer.concat([original, Buffer.from('\n')]);
  journal.versions.set(marker, changed);
  await assert.rejects(publishQuorumRelease(options), /history digest/);
  assert.deepEqual(state.probes, []);
  journal.versions.set(marker, original);
  await publishQuorumRelease(options);
  const { version } = journal;
  journal.versions.set(marker, changed);
  await assert.rejects(publishQuorumRelease(options), /history digest/);
  assert.equal(journal.version, version);
  assert.deepEqual(state.uploads, []);
});

test('a racing release invalidates the repair and its original approval even with identical bytes', async (t) => {
  const { journal, options, state } = await legacyRollback(t);
  const count = journal.writes.length;
  const send = journal.sendRequest.bind(journal);
  journal.sendRequest = async (request) => {
    if (request.method === 'PUT') journal.retain(journal.state);
    return send(request);
  };
  await assert.rejects(publishQuorumRelease(options), { statusCode: 412 });
  await assert.rejects(publishQuorumRelease(options), /Stale Quorum journal/);
  assert.equal(journal.writes.length, count);
  assert.equal(journal.state.pending.zip_source, undefined);
  assert.deepEqual(state.uploads, []);
});

test('repair replay rejects changes during verification and later recovery progress', async (t) => {
  const { journal, options, state } = await legacyRollback(t);
  await publishQuorumRelease(options);
  const count = journal.writes.length;
  state.messages = () => {
    const changed = structuredClone(journal.state);
    changed.pending.operations.push({ target: targets[1], operation: rollbackId });
    journal.appendLinked(changed);
    state.messages = undefined;
    return 0;
  };
  await assert.rejects(publishQuorumRelease(options), /changed during verification/);
  await assert.rejects(publishQuorumRelease(options), /Stale Quorum journal/);
  assert.equal(journal.writes.length, count);
  assert.equal(journal.state.pending.operations.length, 2);
  assert.deepEqual(state.uploads, []);
});

async function pairedReleases(t) {
  const first = await candidate(t);
  await publishQuorumRelease(first.apps);
  const second = await candidate(t, { baseline: first });
  await publishQuorumRelease(second.apps);
  return { first, second, ...guardedDeployment(second, first) };
}

test('readiness checks the retained release with restore disabled and never reserves or deploys it', async (t) => {
  const { first, second, options, state } = await pairedReleases(t);
  const { version } = first.journal;
  delete options.env.QUORUM_POOL_RESTORE_ENABLED;
  const receipt = await publishQuorumRelease({ ...options, stage: 'readiness' });
  assert.equal(receipt.ready, true);
  assert.equal(receipt.switchRequired, true);
  assert.equal(receipt.from, second.apps.approvedHash);
  assert.equal(receipt.sha256, first.apps.approvedHash);
  assert.equal(receipt.pool_origin, first.apps.binding.pool_origin);
  assert.deepEqual(receipt.drain, {
    edits: 0,
    signals: 0,
    dispatches: 0,
    active: 0,
    queuesChecked: 5,
    queued: 0,
    sourceOccupied: false,
    targetOccupied: false,
  });
  assert.deepEqual(state.commands, ['init', 'plan', 'show']);
  assert.equal(state.active, second.apps.binding);
  assert.equal(first.journal.version, version);
  assert.deepEqual(state.uploads, []);
  assert.deepEqual(first.remote.writes, []);
});

test('an old acknowledgement cannot override work appearing during planning or a changed journal', async (t) => {
  const { first, second, options, state } = await pairedReleases(t);
  options.env.QUORUM_DRAINED_SHA256 = second.apps.approvedHash;
  const { version } = first.journal;
  for (const stage of ['readiness', 'restore']) {
    state.counts.signals = 0;
    state.onPlan = () => {
      state.counts.signals++;
    };
    await assert.rejects(publishQuorumRelease({ ...options, stage }), /work remains/);
    assert.equal(first.journal.version, version);
  }
  state.counts.signals = 0;
  state.onPlan = () => {
    first.journal.appendLinked(first.journal.state);
  };
  await assert.rejects(
    publishQuorumRelease({ ...options, stage: 'readiness' }),
    /changed during verification/,
  );
  assert.ok(!state.commands.includes('apply'));
  assert.deepEqual(state.uploads, []);
});

test('ZIP-only forward recovery holds admission through the receipt, skips accepted uploads and verifies read-only replay', async (t) => {
  const first = await candidate(t);
  await publishQuorumRelease(first.apps);
  let interrupted = true;
  const second = await candidate(t, {
    baseline: first,
    status() {
      if (interrupted) throw new Error('interrupted');
    },
  });
  await assert.rejects(publishQuorumRelease(second.apps), /interrupted/);
  interrupted = false;
  const { options, state } = guardedDeployment(first, second, 'recover');
  const { journal } = first;
  const { version } = journal;
  const send = journal.sendRequest.bind(journal);
  let held = false;
  journal.sendRequest = async (request) => {
    if (request.method !== 'GET')
      assert.ok(held, 'checkpoint and receipt checks use the admission lock');
    return send(request);
  };
  options.drainDatabase = async (_, __, work) => {
    assert.equal(held, false);
    held = true;
    try {
      return await work(async () => state.counts);
    } finally {
      held = false;
    }
  };
  state.busy = first.apps.binding.pool_origin;
  await assert.rejects(publishQuorumRelease(options), /work remains/);
  assert.equal(held, false);
  assert.equal(journal.version, version);
  state.busy = undefined;
  state.instances = [{ RuntimeStatus: 'Pending' }];
  await assert.rejects(publishQuorumRelease(options), /work remains/);
  assert.equal(journal.version, version);
  assert.deepEqual(state.uploads, []);
  state.instances = [];
  state.messages = (queue) => (state.uploads.length === 2 && queue.endsWith('-workitems') ? 1 : 0);
  await assert.rejects(publishQuorumRelease(options), /work remains/);
  assert.equal(journal.state.pending.operations.length, 3);
  assert.ok(journal.state.pending.operations.every((entry) => entry.operation === operation));
  assert.equal(journal.state.current.sha256, first.apps.approvedHash);
  state.messages = undefined;
  const receipt = await publishQuorumRelease(options);
  const finalVersion = journal.version;
  state.counts.signals = 1;
  await assert.rejects(publishQuorumRelease(options), /work remains/);
  state.counts.signals = 0;
  assert.deepEqual(await publishQuorumRelease(options), receipt);
  assert.equal(journal.version, finalVersion);
  assert.equal(held, false);
  assert.deepEqual(second.sent, targets);
  assert.deepEqual(state.commands, []);
});

test('ZIP-only rollback requires the verifier and both stopped routes already pointing to the destination', async (t) => {
  const { first, second } = await pairedReleases(t);
  const { options, state } = guardedDeployment(second, first, 'rollback');
  const { version } = first.journal;
  const env = {
    QUORUM_RELEASE_FROM: second.apps.approvedHash,
    QUORUM_DRAINED_SHA256: second.apps.approvedHash,
  };
  for (const stage of ['recover', 'rollback'])
    await assert.rejects(publishQuorumRelease({ ...options, stage, env }), /ZIP drain verifier/);
  state.wrongRoute = 'aidlctest-api';
  await assert.rejects(publishQuorumRelease(options), /Unverified restored route/);
  state.wrongRoute = undefined;
  state.partitions = '2';
  await assert.rejects(publishQuorumRelease(options), /dedicated Quorum/);
  state.partitions = undefined;
  second.pool.customContainerTemplate.containers[0].image = 'unexpected';
  await assert.rejects(publishQuorumRelease(options), /Live session pool/);
  assert.deepEqual(state.sessions, []);
  assert.equal(first.journal.version, version);
  assert.deepEqual(state.uploads, []);
});

test('a blocked ZIP rollback preserves the accepted ID and detects a stale journal on recovery', async (t) => {
  const { first, second } = await pairedReleases(t);
  const { journal } = first;
  const { options, state } = guardedDeployment(second, first, 'rollback');
  state.messages = (queue) => (state.uploads.length && queue.endsWith('-control-01') ? 1 : 0);
  await assert.rejects(publishQuorumRelease(options), /work remains/);
  assert.equal(state.uploads.length, 1);
  assert.deepEqual(journal.state.pending.operations, [{ target: targets[0], operation }]);
  const recover = { ...options, stage: 'recover' };
  state.messages = () => {
    state.messages = undefined;
    journal.appendLinked(journal.state);
    return 0;
  };
  await assert.rejects(publishQuorumRelease(recover), { statusCode: 412 });
  assert.equal(state.uploads.length, 1);
  assert.deepEqual(journal.state.pending.operations, [{ target: targets[0], operation }]);
  await publishQuorumRelease(recover);
  assert.deepEqual(first.sent, [...targets, ...targets]);
  assert.equal(journal.state.pending, null);
  assert.deepEqual(state.commands, []);
});

test('ZIP-only rollback checks both live pools without changing the journal or invoking Terraform when busy', async (t) => {
  const { first, second } = await pairedReleases(t);
  const { options, state } = guardedDeployment(second, first, 'rollback');
  const { version } = first.journal;
  for (const release of [first, second]) {
    state.busy = release.apps.binding.pool_origin;
    await assert.rejects(publishQuorumRelease(options), /work remains/);
    assert.deepEqual(state.uploads, []);
    assert.equal(first.journal.version, version);
  }
  assert.deepEqual(state.commands, []);
});

test('queue activity during planning blocks readiness and restore without reserving a switch', async (t) => {
  const { first, options, state } = await pairedReleases(t);
  const { version } = first.journal;
  for (const stage of ['readiness', 'restore']) {
    state.messages = undefined;
    state.onPlan = () => {
      state.messages = (queue) => (queue.endsWith('-control-03') ? 1 : 0);
    };
    await assert.rejects(publishQuorumRelease({ ...options, stage }), /work remains/);
    assert.equal(first.journal.version, version);
  }
  assert.ok(!state.commands.includes('apply'));
  assert.deepEqual(state.uploads, []);
});

test('work appearing after reservation prevents apply and allows the same restoration to resume', async (t) => {
  const { first, options, state } = await pairedReleases(t);
  state.messages = (queue) => (first.journal.state.pending && queue.endsWith('-workitems') ? 1 : 0);
  await assert.rejects(publishQuorumRelease(options), /work remains/);
  assert.deepEqual(first.journal.state.pending.operations, []);
  assert.ok(!state.commands.includes('apply'));
  assert.deepEqual(state.uploads, []);
  state.messages = undefined;
  await publishQuorumRelease(options);
  assert.equal(state.commands.filter((c) => c === 'apply').length, 1);
  assert.equal(state.uploads.length, 3);
});

test('a competing journal write during the post-reservation scan prevents apply', async (t) => {
  const { first, options, state } = await pairedReleases(t);
  state.messages = () => {
    if (first.journal.state.pending) {
      first.journal.appendLinked(first.journal.state);
      state.messages = undefined;
    }
    return 0;
  };
  await assert.rejects(publishQuorumRelease(options), /changed during verification/);
  assert.ok(!state.commands.includes('apply'));
  assert.deepEqual(state.uploads, []);
});

test('queue work between ZIPs or before the receipt retains accepted IDs for exact recovery', async (t) => {
  const { first, options, state } = await pairedReleases(t);
  for (const boundary of [1, 2, 3]) {
    state.messages = (queue) =>
      state.uploads.length === boundary && queue.endsWith('-control-00') ? 2 : 0;
    await assert.rejects(publishQuorumRelease(options), /work remains/);
    assert.equal(state.uploads.length, boundary);
    assert.equal(first.journal.state.pending.operations.length, boundary);
    assert.ok(
      first.journal.state.pending.operations.every((entry) => entry.operation === operation),
    );
  }
  state.messages = undefined;
  await publishQuorumRelease(options);
  assert.equal(state.commands.filter((c) => c === 'apply').length, 1);
  assert.equal(state.uploads.length, 3);
  assert.equal(first.journal.state.pending, null);
});

test('a changed model route between ZIPs stops deployment before another submission', async (t) => {
  const { first, options, state } = await pairedReleases(t);
  state.messages = () => {
    if (state.uploads.length) state.hub = 'OtherHub';
    return 0;
  };
  await assert.rejects(publishQuorumRelease(options), /Unverified restored route/);
  assert.equal(state.uploads.length, 1);
  assert.deepEqual(first.journal.state.pending.operations, [{ target: targets[0], operation }]);
});

test('the stopped hosts and both sides of the plan must agree with the drain verifier', async (t) => {
  const { first, options, state } = await pairedReleases(t);
  state.hub = 'OtherHub';
  await assert.rejects(publishQuorumRelease(options), /Unverified restored route/);
  assert.deepEqual(state.commands, []);
  state.hub = undefined;
  state.provider = 'otherProvider';
  await assert.rejects(publishQuorumRelease(options), { code: 'QUORUM_HUB_REQUIRED' });
  assert.deepEqual(state.commands, []);
  state.provider = undefined;
  state.partitions = '5';
  await assert.rejects(publishQuorumRelease(options), { code: 'QUORUM_HUB_REQUIRED' });
  assert.deepEqual(state.commands, []);
  state.partitions = undefined;
  for (const change of [
    { before: null },
    { after: { hub_name: 'OtherHub' } },
    { after_unknown: { database_user: true } },
  ]) {
    state.onPlan = (plan) => Object.assign(plan.output_changes.quorum_drain, change);
    await assert.rejects(publishQuorumRelease(options), /Terraform drain verifier changed/);
  }
  assert.ok(!state.commands.includes('apply'));
  assert.equal(first.journal.state.pending, null);
  assert.deepEqual(state.uploads, []);
});

test('a retry requires the saved plan to match each stopped host even on a split route', async (t) => {
  const { first, second, options, state } = await pairedReleases(t);
  // Leave a reserved switch, then simulate a previous apply that updated
  // only the model host. The saved plan must identify which host moved.
  state.onApply = () => {
    throw new Error('interrupted');
  };
  await assert.rejects(publishQuorumRelease(options), /interrupted/);
  state.onApply = undefined;
  state.active = second.apps.binding;
  const { version } = first.journal;
  state.onPlan = (plan) => {
    const done = restorePlan(second.apps.binding, first.apps.binding, first.apps.binding);
    plan.resource_changes[0] = done.resource_changes[0];
  };
  for (const stage of ['readiness', 'restore'])
    await assert.rejects(publishQuorumRelease({ ...options, stage }), /Unverified restored route/);
  assert.equal(first.journal.version, version);
  assert.equal(state.commands.filter((c) => c === 'apply').length, 1);
  assert.deepEqual(state.uploads, []);
  state.active = first.apps.binding;
  state.wrongRoute = 'aidlctest-api';
  state.onPlan = (plan) => {
    const partial = restorePlan(second.apps.binding, first.apps.binding);
    partial.resource_changes[0] = plan.resource_changes[0];
    Object.assign(plan, partial);
  };
  assert.equal(
    (await publishQuorumRelease({ ...options, stage: 'readiness' })).switchRequired,
    true,
  );
  assert.equal(first.journal.version, version);
  state.onApply = () => {
    state.wrongRoute = undefined;
  };
  await publishQuorumRelease(options);
  assert.equal(state.uploads.length, 3);
});

test('a changed Terraform drain output after apply blocks uploads and a no-op retry', async (t) => {
  const { options, state, first } = await pairedReleases(t);
  state.onApply = () => {
    state.outputVerifier = { ...drainBinding(options.binding), partition_count: 2 };
  };
  for (let i = 0; i < 2; i++) {
    await assert.rejects(publishQuorumRelease(options), /Restored Quorum drain binding differs/);
    assert.deepEqual(first.journal.state.pending.operations, []);
    assert.deepEqual(state.uploads, []);
  }
  state.outputVerifier = undefined;
  await publishQuorumRelease(options);
  assert.equal(state.commands.filter((c) => c === 'apply').length, 1);
  assert.equal(state.uploads.length, 3);
});

test('a busy hub after the route switch blocks ZIPs and permits a verified no-switch retry', async (t) => {
  const { first, options, state } = await pairedReleases(t);
  state.onApply = () => {
    state.instances = [{ RuntimeStatus: 'Suspended' }];
  };
  await assert.rejects(publishQuorumRelease(options), /work remains/);
  assert.deepEqual(first.journal.state.pending.operations, []);
  assert.deepEqual(state.uploads, []);
  const { version } = first.journal;
  state.instances = [];
  const receipt = await publishQuorumRelease({ ...options, stage: 'readiness' });
  assert.equal(receipt.switchRequired, false);
  assert.equal(first.journal.version, version);
  assert.deepEqual(state.uploads, []);
  await publishQuorumRelease(options);
  assert.equal(state.commands.filter((c) => c === 'apply').length, 1);
  assert.equal(state.uploads.length, 3);
});

test('readiness rejects outstanding deployments and failed rechecks of completed receipts', async (t) => {
  let status;
  const first = await candidate(t, {
    status(target) {
      if (status && target === 'azure-api')
        return Response.json({ properties: { deploymentId: operation, status } });
    },
  });
  await publishQuorumRelease(first.apps);
  const second = await candidate(t, {
    baseline: first,
    status(target) {
      if (target === 'azure-api') throw new Error('poll interrupted');
    },
  });
  await assert.rejects(publishQuorumRelease(second.apps), /poll interrupted/);
  const { options, state } = guardedDeployment(second, first);
  const preview = () => publishQuorumRelease({ ...options, stage: 'readiness' });
  status = 'BuildPending';
  await assert.rejects(preview(), /Outstanding/);
  assert.deepEqual(state.commands, []);
  status = 'RuntimeFailed';
  assert.equal((await preview()).ready, true);
  status = undefined;
  await publishQuorumRelease(options);
  status = 'RuntimeFailed';
  await assert.rejects(preview(), /Inconsistent deployment/);
  assert.equal(state.uploads.length, 3);
});

test('restores both routes before uploading, then verifies a completed restore without repeating it', async (t) => {
  const { first, second, options, state } = await pairedReleases(t);
  const receipt = await publishQuorumRelease(options);
  assert.equal(receipt.stage, 'restore');
  assert.equal(receipt.rollback, true);
  assert.equal(receipt.from, second.apps.approvedHash);
  assert.equal(receipt.pool_origin, first.apps.binding.pool_origin);
  assert.equal(first.journal.state.previous.sha256, second.apps.approvedHash);
  assert.deepEqual([...new Set(state.reads)], ['aidlctest-quorum', 'aidlctest-api']);
  assert.ok(state.reads.length >= 8);
  assert.deepEqual(await publishQuorumRelease(options), receipt);
  assert.equal(state.commands.filter((name) => name === 'apply').length, 1);
  assert.equal(state.uploads.length, 3);
  assert.deepEqual(first.remote.writes, []);
});

test('resumes a lost Terraform response and interrupted ZIP rollback over a partial update', async (t) => {
  let interrupt = false;
  const first = await candidate(t, {
    status(target) {
      if (interrupt && target === 'azure-broker') throw new Error('poll interrupted');
    },
  });
  await publishQuorumRelease(first.apps);
  const second = await candidate(t, {
    baseline: first,
    status: () =>
      Response.json({ properties: { deploymentId: operation, status: 'RuntimeFailed' } }),
  });
  await assert.rejects(publishQuorumRelease(second.apps), /review/);
  const { options, state } = guardedDeployment(second, first);
  state.onApply = () => {
    throw new Error('apply response lost');
  };
  await assert.rejects(publishQuorumRelease(options), /response lost/);
  assert.equal(state.uploads.length, 0);
  assert.deepEqual(first.journal.state.pending.operations, []);
  await assert.rejects(
    publishQuorumRelease({ ...rollback(second, first), stage: 'recover' }),
    /pending Quorum pool restoration/,
  );
  state.wrongRoute = 'aidlctest-api';
  await assert.rejects(publishQuorumRelease(options), /Unverified restored route/);
  assert.equal(state.uploads.length, 0);
  state.wrongRoute = undefined;
  interrupt = true;
  await assert.rejects(publishQuorumRelease(options), /poll interrupted/);
  interrupt = false;
  assert.equal(state.uploads.length, 2);
  const receipt = await publishQuorumRelease(options);
  assert.equal(receipt.sha256, first.apps.approvedHash);
  assert.equal(first.journal.state.previous, null);
  assert.equal(first.journal.state.pending, null);
  assert.equal(state.commands.filter((name) => name === 'apply').length, 1);
  assert.equal(state.uploads.length, 3);
});

test('drain configuration, source binding, runtime policy and live destination fence any Terraform work', async (t) => {
  const { first, second, options, state } = await pairedReleases(t);
  const { binding, env } = options;
  for (const mutation of [
    { QUORUM_POOL_RESTORE_ENABLED: 'false' },
    { QUORUM_DRAIN_BINDING: '', QUORUM_DRAINED_SHA256: second.apps.approvedHash },
    { QUORUM_RELEASE_FROM: 'initial' },
  ])
    await assert.rejects(
      publishQuorumRelease({ ...options, env: { ...env, ...mutation } }),
      /drain verifier/,
    );
  await assert.rejects(
    publishQuorumRelease({ ...options, binding: first.apps.binding }),
    /matching source/,
  );
  const stale = { ...binding, pool_settings: { ...binding.pool_settings, max_sessions: 99 } };
  await assert.rejects(publishQuorumRelease({ ...options, binding: stale }), /matching source/);
  // Exercise the policy checks on a pre-chain receipt.
  first.journal.metadata.clear();
  const record = first.journal.state.previous;
  const saved = record.pool_settings;
  for (const settings of [
    { ...saved, route_sha256: hash('new key') },
    { ...saved, copilot_egress: 'enterprise' },
    undefined,
  ]) {
    record.pool_settings = settings;
    await assert.rejects(publishQuorumRelease(options), /matching source/);
  }
  record.pool_settings = saved;
  const fetcher = (url, req) =>
    url.includes('/sessionPools/')
      ? new Response('absent', { status: 404 })
      : options.fetcher(url, req);
  await assert.rejects(publishQuorumRelease({ ...options, fetcher }), /Unable to read/);
  assert.deepEqual(state.commands, []);
  assert.deepEqual(state.uploads, []);
  assert.equal(first.journal.state.pending, null);
});

test('an unresolved POST or a concurrent release blocks Terraform before apply', async (t) => {
  const { first, second, options, state } = await pairedReleases(t);
  state.onPlan = () => {
    first.journal.appendLinked(first.journal.state);
  };
  await assert.rejects(publishQuorumRelease(options), { statusCode: 412 });
  assert.deepEqual(state.commands, ['init', 'plan', 'show']);
  assert.deepEqual(state.uploads, []);
  const third = await candidate(t, {
    baseline: second,
    source: 'c'.repeat(40),
    upload() {
      throw new Error('lost POST');
    },
  });
  await assert.rejects(publishQuorumRelease(third.apps), /lost POST/);
  const attempt = guardedDeployment(third, second);
  await assert.rejects(publishQuorumRelease(attempt.options), /Unresolved/);
  assert.deepEqual(attempt.state.commands, []);
});

test('a retained image cannot restore a pool exposing its pull identity or running a substituted worker', async (t) => {
  const { first, options, state } = await pairedReleases(t);
  const { pool } = first;
  const original = structuredClone(pool);
  for (const alter of [
    () => {
      pool.managedIdentitySettings[0].lifecycle = 'Main';
    },
    () => {
      pool.customContainerTemplate.registryCredentials.identity = 'system';
    },
    () => {
      pool.customContainerTemplate.containers[0].env[0].value = 'other';
    },
    () => {
      pool.customContainerTemplate.containers[0].command = ['other'];
    },
    () => {
      pool.customContainerTemplate.containers[0].env.push({
        name: 'WORKER_NETWORK_PROFILE',
        value: 'aidlctest:enterprise',
      });
    },
    () => {
      pool.customContainerTemplate.containers[0].volumeMounts = [{ name: 'injected' }];
    },
    () => {
      pool.customContainerTemplate.secrets = [{ name: 'injected' }];
    },
  ]) {
    alter();
    await assert.rejects(publishQuorumRelease(options), /identity or worker configuration/);
    Object.assign(pool, structuredClone(original));
  }
  assert.deepEqual(state.commands, []);
  assert.deepEqual(state.uploads, []);
});

test('Quorum rejects invalid verifier, journal and restore configuration before acquiring tokens', async (t) => {
  const { options, state } = await pairedReleases(t);
  let calls = 0;
  const publish = (stage, extra) =>
    publishQuorumRelease({
      ...options,
      stage,
      credential: {
        getToken() {
          calls++;
          throw new Error('Unexpected authentication');
        },
      },
      env: { ...options.env, ...extra },
    });
  const verifier = JSON.parse(options.env.QUORUM_DRAIN_BINDING);
  await assert.rejects(
    publish('restore', {
      QUORUM_DRAIN_BINDING: JSON.stringify({ ...verifier, client_id: options.binding.client_id }),
    }),
    /drain binding/,
  );
  await assert.rejects(publish('restore', { QUORUM_JOURNAL_ANCHOR: '{}' }), /journal anchor/);
  await assert.rejects(publish('readiness', { QUORUM_RESTORE_BACKEND: '{}' }), /protected backend/);
  const vars = JSON.parse(options.env.QUORUM_RESTORE_TFVARS);
  vars.quorum_host.hub_name = 'DifferentHub';
  await assert.rejects(
    publish('restore', { QUORUM_RESTORE_TFVARS: JSON.stringify(vars) }),
    /protected backend/,
  );
  const { apps, worker } = await releaseFixture(t);
  const credential = {
    getToken() {
      calls++;
      throw new Error('Unexpected authentication');
    },
  };
  await assert.rejects(
    publishQuorumRelease({
      ...apps,
      stage: 'reconcile',
      credential,
      env: {
        ...apps.env,
        QUORUM_DRAIN_BINDING: JSON.stringify(verifier),
        QUORUM_RELEASE_FROM: hash('previous'),
        QUORUM_JOURNAL_RECONCILIATION: '{}',
      },
    }),
    /journal versions/,
  );
  await assert.rejects(
    publishQuorumRelease({ ...apps, credential, env: { QUORUM_RELEASE_FROM: apps.approvedHash } }),
    /release source/,
  );
  await assert.rejects(
    publishQuorumRelease({
      ...worker,
      credential,
      binding: { ...worker.binding, kind: 'intent-worker' },
    }),
    /dedicated image publisher/,
  );
  assert.equal(calls, 0);
  assert.deepEqual(state.commands, []);
});

test('offline Quorum readiness validates the retained worker and backend without running Terraform', async (t) => {
  const { options, state } = await pairedReleases(t);
  const { binding, directory, approvedHash } = options;
  const env = {
    ...options.env,
    QUORUM_RELEASES_ENABLED: 'true',
    QUORUM_RELEASE_BINDING: JSON.stringify(binding),
    QUORUM_APPROVED_SHA256: approvedHash,
    QUORUM_CANDIDATE_REVISION: options.revision,
    AZURE_SUBSCRIPTION_ID: binding.subscription_id,
    AZURE_TENANT_ID: binding.tenant_id,
    AZURE_CLIENT_ID: binding.client_id,
  };
  delete env.QUORUM_POOL_RESTORE_ENABLED;
  const run = (stage) => preflightAzure(['quorum', stage, directory], { env });
  assert.equal((await run('readiness')).cloudQualified, false);
  await assert.rejects(run('restore'), /QUORUM_POOL_RESTORE_ENABLED/);
  env.QUORUM_POOL_RESTORE_ENABLED = 'true';
  assert.equal((await run('restore')).applied, false);
  const variables = JSON.parse(env.QUORUM_RESTORE_TFVARS);
  variables.quorum.additional_workers = {};
  env.QUORUM_RESTORE_TFVARS = JSON.stringify(variables);
  await assert.rejects(run('restore'), /deployment settings/);
  assert.deepEqual(state.commands, []);
});

test('Quorum smoke verifies the anchored current stopped release without restoring or deploying', async (t) => {
  const first = await candidate(t);
  const receipt = await publishQuorumRelease(first.apps);
  const { options, state } = guardedDeployment(first, first, 'recover');
  const { binding } = options;
  const env = {
    ...options.env,
    QUORUM_RELEASE_BINDING: JSON.stringify(binding),
    QUORUM_APPROVED_SHA256: receipt.sha256,
    QUORUM_CANDIDATE_REVISION: receipt.revision,
    QUORUM_JOURNAL_ANCHOR: JSON.stringify(receipt.journal_anchor),
    AZURE_TENANT_ID: binding.tenant_id,
    AZURE_CLIENT_ID: binding.client_id,
    AZURE_SUBSCRIPTION_ID: binding.subscription_id,
  };
  const run = (overrides) =>
    smokeAzure(['quorum', 'stopped', options.directory, '--live'], {
      ...options,
      env: { ...env, ...overrides },
    });
  const before = first.journal.version;
  const calls = first.calls.length;
  const preview = (overrides) =>
    preflightAzure(['quorum', 'smoke-stopped', options.directory], {
      env: {
        ...env,
        QUORUM_RELEASE_FROM: undefined,
        QUORUM_RELEASES_ENABLED: 'true',
        ...overrides,
      },
      head: () => assert.fail('unexpected head lookup'),
    });
  assert.equal((await preview()).offline, true);
  await assert.rejects(preview({ QUORUM_JOURNAL_ANCHOR: '' }), /QUORUM_JOURNAL_ANCHOR/);
  await assert.rejects(preview({ QUORUM_RELEASES_ENABLED: '' }), /QUORUM_RELEASES_ENABLED/);
  await assert.rejects(run({ QUORUM_JOURNAL_ANCHOR: '' }), /release settings/);
  await assert.rejects(run({ QUORUM_APPROVED_SHA256: hash('stale') }), /candidate and routes/);
  assert.equal(first.calls.length, calls);
  const result = await run();
  assert.equal(result.queuesChecked, 5);
  assert.equal(result.verified, true);
  assert.equal(result.cloudQualified, false);
  state.counts.edits = 1;
  await assert.rejects(run(), /stopped Quorum sites and drain/);
  state.counts.edits = 0;
  state.hub = 'UnapprovedHub';
  await assert.rejects(run(), /stopped Quorum sites and drain/);
  assert.equal(first.journal.version, before);
  state.hub = undefined;
  first.journal.appendLinked(first.journal.state);
  await assert.rejects(run(), /current Quorum journal/);
  assert.deepEqual(state.commands, []);
  assert.deepEqual(state.uploads, []);
  assert.deepEqual(first.remote.writes, []);
});

async function managedDeployment(t, { managed = true, egress = true } = {}) {
  const first = await candidate(t, { managed });
  if (egress) {
    first.apps.binding.pool_settings.copilot_egress = 'business';
    first.pool.sessionNetworkConfiguration.status = 'EgressEnabled';
    first.apps.binding.pool_settings.public_key_sha256 = hash(encodedKey);
    const template = first.pool.customContainerTemplate;
    template.containers[0].env[0].value = encodedKey;
    template.containers[0].env.push({
      name: 'WORKER_NETWORK_PROFILE',
      value: 'aidlctest:business',
    });
    template.ingress = { targetPort: 8080 };
    first.pool.dynamicPoolConfiguration = {
      lifecycleConfiguration: { lifecycleType: 'Timed', cooldownPeriodInSeconds: 600 },
    };
  }
  const receipt = await publishQuorumRelease(first.apps);
  const { options, state } = guardedDeployment(first, first, 'recover');
  managedSites(options, state, receipt);
  const run = (stage, overrides) =>
    manageQuorumDeployment({ ...options, stage, env: { ...options.env, ...overrides } });
  const smoke = (expected, overrides) =>
    smokeAzure(['quorum', expected, options.directory, '--live'], {
      ...options,
      env: { ...options.env, ...overrides },
    });
  const preview = (stage, overrides) =>
    preflightAzure(['quorum', stage, ...(stage === 'deactivate' ? [] : [options.directory])], {
      env: { ...options.env, ...overrides },
    });
  return { first, options, state, receipt, run, smoke, preview };
}

test('Quorum isolates a stopped disposable worker and rechecks pool, journal, sessions and admission', async (t) => {
  const { first, options, state, smoke, preview, run } = await managedDeployment(t);
  const isolated = isolationPool(t, 'quorum', options);
  assert.equal((await preview('smoke-isolation')).offline, true);
  const proof = await smoke('isolation');
  assert.equal(proof.verified, true);
  assert.equal(proof.isolation.workerDigest, options.binding.worker_digest);
  assert.equal(proof.isolation.copilotEgress, 'business');
  assert.equal(proof.cloudQualified, false);
  assert.equal(isolated.stops, 1);
  for (const override of [
    { publicKeySha256: 'other' },
    { metadataBlocked: false },
    { token: 'private' },
    { role: 'intent' },
  ]) {
    isolated.override = override;
    await assert.rejects(smoke('isolation'), /stopped Quorum/);
    assert.equal(isolated.sessions.size, 0);
  }
  isolated.override = undefined;
  isolated.stopped = () => {
    state.busy = options.binding.pool_origin;
  };
  await assert.rejects(smoke('isolation'), /stopped Quorum/);
  await assert.rejects(smoke('isolation'), /stopped Quorum/);
  state.busy = null;
  isolated.stopped = undefined;
  assert.equal(isolated.probes, 6);
  assert.equal(isolated.stops, 6);
  assert.deepEqual(state.writes, []);
  const profile = first.pool.customContainerTemplate.containers[0].env.pop();
  await assert.rejects(smoke('isolation'), /registry and pool/);
  first.pool.customContainerTemplate.containers[0].env.push(profile);
  await run('activate');
  await assert.rejects(smoke('isolation'), /stopped Quorum/);
  const active = await smoke('active');
  assert.equal(active.poolSha256, proof.poolSha256);
  assert.equal(active.workerDigest, proof.isolation.workerDigest);
  assert.equal(active.copilotEgress, proof.isolation.copilotEgress);
  assert.equal(isolated.probes, 6);
});

test('Quorum isolation refuses disabled egress offline and rejects a pool change during session cleanup', async (t) => {
  const disabled = await managedDeployment(t, { egress: false });
  await assert.rejects(disabled.preview('smoke-isolation'), /restricted worker egress/);
  await assert.rejects(disabled.smoke('isolation'), /release settings/);
  const { first, options, smoke, state } = await managedDeployment(t);
  const isolated = isolationPool(t, 'quorum', options);
  isolated.stopped = () => {
    first.pool.managedIdentitySettings[0].lifecycle = 'Main';
  };
  await assert.rejects(smoke('isolation'), /stopped Quorum/);
  assert.equal(isolated.stops, 1);
  assert.deepEqual(state.writes, []);
});

test('Quorum activates peers before the API, verifies active sites without writes and drains in reverse', async (t) => {
  const { first, options, state, receipt, run, smoke, preview } = await managedDeployment(t);
  const before = first.journal.version;
  for (const stage of ['activate', 'deactivate', 'smoke-active', 'smoke-stopped'])
    assert.ok((await preview(stage)).offline);
  assert.ok((await smoke('stopped')).verified);
  await assert.rejects(smoke('active'), /active Quorum/);
  assert.deepEqual(state.writes, []);
  assert.ok((await run('activate')).active);
  const started = [
    'azure-quorum/config/appsettings',
    'azure-quorum/start',
    'azure-broker/start',
    'azure-api/config/appsettings',
    'azure-api/start',
    'open',
  ];
  assert.deepEqual(state.writes, started);
  assert.equal(state.settings['azure-api'].QUORUM_RELEASE_SHA256, receipt.sha256);
  assert.equal(state.admitted, receipt.sha256);
  await run('activate');
  const result = await smoke('active', { QUORUM_ACTIVATION_ENABLED: '' });
  assert.ok(result.verified);
  assert.equal(result.deploymentSha256, deploymentDigest(options.binding));
  assert.equal(
    result.dashboardRouteSha256,
    quorumDashboardDigest(
      'aidlctest-api.region.azurewebsites.net',
      'aidlctest-broker.region.azurewebsites.net',
    ),
  );
  assert.ok(Number.isFinite(Date.parse(result.verifiedAt)));
  assert.equal(result.queuesChecked, 5);
  assert.equal(result.sha256, receipt.sha256);
  await assert.rejects(smoke('stopped'), /stopped Quorum/);
  state.disabled = 'quorum-signals';
  await assert.rejects(smoke('active'), /active Quorum/);
  state.disabled = undefined;
  state.counts.edits = 1;
  await assert.rejects(smoke('active'), /active Quorum/);
  assert.deepEqual(state.writes, started);
  await assert.rejects(run('deactivate'), /work remains/);
  assert.equal(state.admitted, null);
  assert.deepEqual(state.writes, [...started, 'close']);
  state.counts.edits = 0;
  await run('deactivate');
  await run('deactivate');
  assert.ok((await smoke('stopped')).verified);
  assert.deepEqual(state.writes, [
    ...started,
    'close',
    'azure-api/stop',
    'azure-api/config/appsettings',
    'azure-broker/stop',
    'azure-quorum/stop',
    'azure-quorum/config/appsettings',
  ]);
  assert.equal(state.settings['azure-api'].QUORUM_RELEASE_SHA256, undefined);
  assert.equal(first.journal.version, before);
  assert.deepEqual(state.uploads, []);
  assert.deepEqual(first.remote.writes, []);
  assert.deepEqual(state.commands, []);
});

test('activation requires independent approvals, guarded packages, live routes and an idle hub', async (t) => {
  const { first, run, smoke, state, preview } = await managedDeployment(t);
  const before = first.calls.length;
  for (const change of [
    { QUORUM_ACTIVATION_ENABLED: 'false' },
    { QUORUM_RELEASE_FROM: 'initial' },
    { QUORUM_JOURNAL_ANCHOR: '' },
    {
      QUORUM_ACTIVATION_BINDING: JSON.stringify({
        ...state.pins,
        drain_client_id: first.apps.binding.client_id,
      }),
    },
  ]) {
    await assert.rejects(preview('activate', change));
    await assert.rejects(run('activate', change));
  }
  await assert.rejects(smoke('active', { QUORUM_ACTIVATION_BINDING: '' }), /candidate and routes/);
  await assert.rejects(smoke('activate'), /Requires explicit/);
  assert.equal(first.calls.length, before);
  state.instances = [{ RuntimeStatus: 'Running' }];
  await assert.rejects(run('activate'), /work remains/);
  state.instances = [];
  state.settings['azure-broker'].COPILOT_OAUTH_CLIENT_ID = 'other';
  await assert.rejects(run('activate'), /settings changed/);
  state.settings['azure-broker'].COPILOT_OAUTH_CLIENT_ID = 'github';
  state.admitted = 'f'.repeat(64);
  await assert.rejects(run('activate'), /active Quorum release/);
  assert.deepEqual(state.writes, []);
  for (const change of [{ managed: false }, { egress: false }]) {
    const blocked = await managedDeployment(t, change);
    await assert.rejects(blocked.run('activate'), /admission-aware/);
    assert.deepEqual(blocked.state.writes, []);
  }
});

test('interrupted activation is resumable and missing registrations cannot open admission', async (t) => {
  const { run, state, smoke } = await managedDeployment(t);
  state.afterWrite = (name) => {
    if (name === 'azure-broker/start') throw new Error('lost response');
  };
  await assert.rejects(run('activate'), /lost response/);
  assert.equal(state.admitted, null);
  state.disabled = 'quorum-work-v1';
  await assert.rejects(run('activate'), /settle/);
  assert.equal(state.admitted, null);
  state.disabled = undefined;
  await run('activate');
  assert.ok((await smoke('active')).verified);
  assert.equal(state.writes.filter((op) => op.endsWith('/start')).length, 3);
  state.settings['azure-api'].QUORUM_RELEASE_SHA256 = 'c'.repeat(64);
  await assert.rejects(smoke('active'), /active Quorum/);
});

test('journal drift after starting the API leaves Quorum closed', async (t) => {
  const { first, state, run } = await managedDeployment(t);
  state.afterWrite = (name) => {
    if (name === 'azure-api/start') first.journal.appendLinked(first.journal.state);
  };
  await assert.rejects(run('activate'), /release changed during verification/);
  assert.equal(state.admitted, null);
  assert.ok(!state.writes.includes('open'));
});

test('private host probe failures do not open admission or require enabling a broken listener to shut down', async (t) => {
  const { run, state, smoke } = await managedDeployment(t);
  for (const name of targets) {
    state.badProbe = name;
    await assert.rejects(run('activate'), /private authentication challenge/);
    assert.equal(state.admitted, null);
  }
  state.badProbe = undefined;
  await run('activate');
  const before = state.writes.length;
  state.badProbe = 'azure-api';
  await assert.rejects(smoke('active'), /active Quorum/);
  assert.equal(state.writes.length, before);
  state.disabled = 'quorum-check-v1';
  await run('deactivate');
  assert.equal(state.admitted, null);
  assert.equal(state.running.size, 0);
});

test('shutdown remains anchored after the original artifact expires and never reopens admission', async (t) => {
  const { run, smoke, options, state, first, preview } = await managedDeployment(t);
  await run('activate');
  options.directory = undefined;
  first.remote.denied = true;
  const before = state.writes.length;
  assert.equal((await preview('deactivate')).candidateChecked, false);
  await assert.rejects(run('activate'));
  await assert.rejects(smoke('active'));
  await assert.rejects(run('deactivate', { QUORUM_JOURNAL_ANCHOR: '' }), /journal anchor/);
  await assert.rejects(
    manageQuorumDeployment({ ...options, stage: 'deactivate', revision: 'b'.repeat(40) }),
    /committed Quorum release/,
  );
  assert.equal(state.writes.length, before);
  await run('deactivate', { QUORUM_ACTIVATION_ENABLED: '' });
  assert.equal(state.admitted, null);
  assert.equal(state.running.size, 0);
});
