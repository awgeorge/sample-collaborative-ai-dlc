import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { packageQuorumWorker } from '../package-quorum-worker.mjs';
import { quorumSessionProof } from '../../lambda/shared/platform/quorum-session.js';

test('runs the standalone Quorum package with only a fixture executable and a public key', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'quorum-bundle-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await packageQuorumWorker(dir);
  assert.deepEqual((await readdir(dir)).toSorted(), [
    '.dockerignore',
    'Dockerfile',
    'index.js',
    'package-lock.json',
    'package.json',
  ]);
  const lock = JSON.parse(await readFile(path.join(dir, 'package-lock.json'), 'utf8'));
  const cli = 'node_modules/@github/copilot-linux-x64';
  assert.deepEqual(Object.keys(lock.packages), ['', cli]);
  assert.equal(lock.packages[cli].dev, undefined);
  assert.equal(lock.packages[cli].optional, undefined);
  assert.equal(
    lock.packages[cli].version,
    lock.packages[''].dependencies['@github/copilot-linux-x64'],
  );
  assert.match(lock.packages[cli].integrity, /^sha512-/);
  const { loadQuorumWorker } = await import(pathToFileURL(path.join(dir, 'index.js')));
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const key = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  const env = { QUORUM_SESSION_PUBLIC_KEY: key };
  await assert.rejects(loadQuorumWorker({ QUORUM_SESSION_PUBLIC_KEY: 'invalid' }));
  for (const name of [
    'IDENTITY_ENDPOINT',
    'MSI_ENDPOINT',
    'AZURE_CLIENT_SECRET',
    'GITHUB_TOKEN',
    'AZURE_CLIENT_ID',
    'AWS_ACCESS_KEY_ID',
    'https_proxy',
    'NODE_OPTIONS',
  ])
    await assert.rejects(loadQuorumWorker({ ...env, [name]: 'fixture' }), /credential-free/);
  await assert.rejects(loadQuorumWorker(env), { code: 'ENOENT' });
  const folder = path.join(dir, cli);
  await mkdir(folder, { recursive: true });
  await writeFile(
    path.join(folder, 'copilot'),
    `#!${process.execPath}
    process.stdin.resume().on('end', () => {
      console.log(JSON.stringify({ type: 'assistant.message', data: { content: 'fixture reply' } }));
      console.log(JSON.stringify({ type: 'result', exitCode: 0 }));
    });
  `,
    { mode: 0o700 },
  );
  const server = await loadQuorumWorker(env);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const probe = await fetch(origin + '/quorum/challenge', { method: 'POST' });
  const { challenge } = await probe.json();
  const body = JSON.stringify({
    prompt: 'test',
    model: 'pinned',
    lease: {
      version: 1,
      expiresAt: Date.now() + 10000,
      authorizationExpiresAt: Date.now() + 20000,
      material: { type: 'github-user-token', value: 'gho_fixture' },
    },
  });
  const signature = sign('sha256', quorumSessionProof(challenge, body), privateKey);
  const response = await fetch(origin + '/quorum/run', {
    method: 'POST',
    body,
    headers: {
      'Content-Type': 'application/json',
      'X-Quorum-Signature': signature.toString('base64url'),
    },
  });
  assert.deepEqual(await response.json(), { ok: true, text: 'fixture reply' });
});
