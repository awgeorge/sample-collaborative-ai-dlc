import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync, symlinkSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { prepareIntentRelease, verifyIntentRelease } from '../package-intent-release.mjs';
import { verifyQuorumRelease } from '../package-quorum-release.mjs';
import {
  temporaryRelease,
  revision,
  hash,
  fixtureImage,
  fixturePackages,
} from './helpers/quorum-release.mjs';

const targets = ['azure-intent-broker', 'azure-intent-gateway', 'azure-intent-controller'];
test('binds the scanned intent image, runtime, revision and three private ZIPs to the approved release', async (t) => {
  const directory = temporaryRelease(t);
  let runtimeVersion,
    image,
    scanned = false;
  const release = await prepareIntentRelease({
    directory,
    revision,
    run(command, args) {
      assert.equal(command, 'docker');
      if (args[0] === 'buildx') {
        runtimeVersion = readFileSync(path.join(args.at(-1), 'runtime-version'), 'utf8').trim();
        assert.match(runtimeVersion, /^[a-f0-9]{64}$/);
        assert.ok(args.includes('io.aidlc.intent.runtime-version=' + runtimeVersion));
        assert.ok(args.includes('org.opencontainers.image.revision=' + revision));
        assert.ok(!args.includes('--push'));
        const npmApproval = hash(readFileSync(path.join(args.at(-1), 'checks/npm-approval.json')));
        assert.ok(args.includes('io.aidlc.intent.npm-approval-sha256=' + npmApproval));
        image = fixtureImage(directory, { runtimeVersion, npmApproval });
      } else {
        assert.ok(args.includes('/image@' + image.manifest.digest));
        assert.ok(args.includes('HIGH,CRITICAL'));
        scanned = true;
      }
    },
    packageFunctions: (dir) => {
      assert.ok(scanned);
      return fixturePackages(dir, targets);
    },
  });
  const verify = (sha) => verifyIntentRelease(directory, revision, sha);
  assert.equal(release.version, 2);
  const catalog = path.join(directory, 'npm-approval.json');
  const approved = readFileSync(catalog);
  assert.equal(release.npm_approval_sha256, hash(approved));
  assert.equal(release.runtime_version, runtimeVersion);
  const { release: manifest } = await verify(release.sha256);
  assert.deepEqual(Object.keys(manifest.functions), targets);
  await assert.rejects(verify('0'.repeat(64)), /Unapproved/);
  await assert.rejects(verifyQuorumRelease(directory, revision, release.sha256), /version/);
  const file = path.join(directory, 'release.json');
  const original = readFileSync(file);
  async function rejectManifest(changes, pattern) {
    const candidate = JSON.stringify({ ...manifest, ...changes });
    writeFileSync(file, candidate);
    await assert.rejects(verify(hash(candidate)), pattern);
  }
  unlinkSync(catalog);
  await assert.rejects(verify(release.sha256), { code: 'ENOENT' });
  symlinkSync(
    new URL('../../lambda/shared/platform/intent-npm-approval.json', import.meta.url),
    catalog,
  );
  await assert.rejects(verify(release.sha256), /npm catalog/);
  unlinkSync(catalog);
  writeFileSync(catalog, 'changed');
  await assert.rejects(verify(release.sha256), /npm catalog/);
  await rejectManifest({ npm_approval_sha256: hash('changed') }, /platform/);
  writeFileSync(catalog, approved);
  await rejectManifest({ npm_approval_sha256: undefined }, /npm catalog/);
  await rejectManifest({ version: 1 }, /version/);
  await rejectManifest({ version: 1, npm_approval_sha256: undefined }, /platform/);
  const swapped = JSON.stringify({ ...manifest, runtime_version: 'a'.repeat(64) });
  writeFileSync(file, swapped);
  await assert.rejects(verify(hash(swapped)), /platform/);
  writeFileSync(file, original);
  writeFileSync(path.join(directory, targets[2], 'released-package.zip'), 'other');
  await assert.rejects(verify(release.sha256), /intent-controller/);
  writeFileSync(image.layer, 'changed');
  await assert.rejects(verify(release.sha256), /OCI/);
});

test('can still verify a pre-catalog intent artifact against its original hash for maintenance', async (t) => {
  const directory = temporaryRelease(t);
  const runtimeVersion = hash('previous runtime');
  const { manifest } = fixtureImage(directory, { runtimeVersion });
  const release = {
    version: 1,
    kind: 'intent',
    revision,
    runtime_version: runtimeVersion,
    worker_digest: manifest.digest,
    functions: fixturePackages(directory, targets),
  };
  const bytes = JSON.stringify(release);
  writeFileSync(path.join(directory, 'release.json'), bytes);
  assert.deepEqual((await verifyIntentRelease(directory, revision, hash(bytes))).release, release);
});

test('refuses a Quorum worker before scan or private ZIP packaging', async (t) => {
  const directory = temporaryRelease(t);
  await assert.rejects(
    prepareIntentRelease({
      directory,
      revision,
      run: () => fixtureImage(directory),
      packageFunctions: () => assert.fail(),
    }),
    /platform/,
  );
  assert.equal(existsSync(path.join(directory, 'release.json')), false);
});
