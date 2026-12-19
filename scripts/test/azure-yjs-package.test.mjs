import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { packageAzureYjs } from '../package-azure-yjs.mjs';

test('private Yjs build context loads independently and refuses to include stale settings', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'azure yjs '));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = await packageAzureYjs(path.join(root, 'context'));
  const run = spawnSync(process.execPath, ['index.js'], {
    cwd,
    env: {},
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /AZURE_YJS_CLIENT_ID is required/);
  const lock = await readFile(path.join(cwd, 'package-lock.json'), 'utf8');
  assert.doesNotMatch(lock, /@aws-sdk|gremlin|aws-jwt-verify/);
  assert.ok(JSON.parse(lock).packages['node_modules/yjs'].integrity);
  await writeFile(path.join(cwd, 'local.settings.json'), 'local');
  await assert.rejects(packageAzureYjs(cwd), { code: 'EEXIST' });
  assert.equal(await readFile(path.join(cwd, 'local.settings.json'), 'utf8'), 'local');
});
