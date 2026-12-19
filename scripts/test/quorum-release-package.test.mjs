import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { prepareQuorumRelease, verifyQuorumRelease } from '../package-quorum-release.mjs';
import {
  fixtureImage,
  fixturePackages,
  hash,
  revision,
  temporaryRelease,
} from './helpers/quorum-release.mjs';

test('scans a fresh isolated amd64 layout and binds the exact image and all three ZIPs to one revision', async (t) => {
  const directory = temporaryRelease(t);
  let image,
    context,
    scanned = false;
  const candidate = await prepareQuorumRelease({
    directory,
    revision,
    run(command, args, options) {
      assert.equal(command, 'docker');
      if (args[0] === 'buildx') {
        assert.equal(options.cwd, directory);
        assert.equal(args[args.indexOf('--platform') + 1], 'linux/amd64');
        assert.ok(args.includes('org.opencontainers.image.revision=' + revision));
        assert.ok(args.includes('type=oci,dest=worker,tar=false'));
        assert.ok(!args.includes('--push'));
        context = args.at(-1);
        assert.deepEqual(readdirSync(context).toSorted(), [
          '.dockerignore',
          'Dockerfile',
          'index.js',
          'package-lock.json',
          'package.json',
        ]);
        image = fixtureImage(directory);
        return;
      }
      assert.equal(args[0], 'run');
      assert.ok(args.includes(path.join(directory, 'worker') + ':/image:ro'));
      assert.ok(args.includes('/image@' + image.manifest.digest));
      assert.ok(args.includes('HIGH,CRITICAL'));
      assert.equal(args[args.indexOf('--exit-code') + 1], '1');
      assert.ok(!args.join(' ').includes('docker.sock'));
      scanned = true;
    },
    packageFunctions: fixturePackages,
  });
  assert.ok(scanned);
  assert.ok(!existsSync(context));
  assert.equal(candidate.quorum_admission, 1);
  assert.equal(candidate.worker_digest, image.manifest.digest);
  assert.equal(candidate.sha256, hash(readFileSync(path.join(directory, 'release.json'))));
  const verify = () => verifyQuorumRelease(directory, revision, candidate.sha256);
  const result = await verify();
  assert.equal(result.image.blobs.length, 2);
  assert.equal(hash(result.image.manifest.bytes), candidate.worker_digest.slice(7));
  await assert.rejects(verifyQuorumRelease(directory, revision, '0'.repeat(64)), /Unapproved/);
  await assert.rejects(
    verifyQuorumRelease(directory, 'b'.repeat(40), candidate.sha256),
    /revision/,
  );
  const zip = path.join(directory, 'azure-api/released-package.zip');
  writeFileSync(zip, 'other');
  await assert.rejects(verify(), /azure-api/);
  writeFileSync(zip, 'azure-api');
  writeFileSync(image.layer, '"changed"');
  await assert.rejects(verify(), /digest mismatch/);
  await assert.rejects(prepareQuorumRelease({ directory, revision }), { code: 'EEXIST' });
});

test('rejects other architectures, privileged users, foreign layers and failing scans before writing a release', async (t) => {
  for (const [params, error] of [
    [{ platform: 'arm64' }, /platform/],
    [{ user: 'root' }, /platform/],
    [{ external: true }, /descriptor/],
    [{}, /blocked scan/],
  ]) {
    const directory = temporaryRelease(t);
    await assert.rejects(
      prepareQuorumRelease({
        directory,
        revision,
        run(_command, args) {
          if (args[0] === 'buildx') fixtureImage(directory, params);
          else throw new Error('blocked scan');
        },
        packageFunctions: () => assert.fail('Unscanned packages'),
      }),
      error,
    );
    assert.ok(!existsSync(path.join(directory, 'release.json')));
  }
});
