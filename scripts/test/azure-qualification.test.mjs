import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmodSync, unlinkSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { qualifyAzure } from '../azure-qualification.mjs';
import { qualification } from './helpers/azure-dashboard.mjs';

test('offline qualification pins the target without reading credentials, contacting a host or claiming live success', async (t) => {
  const { args, env, requests, fetcher, scope, tokenFile } = qualification(t);
  unlinkSync(tokenFile);
  const approved = env.AZURE_QUALIFICATION_APPROVED_SHA256;
  delete env.AZURE_QUALIFICATION_APPROVED_SHA256;
  const result = await qualifyAzure(args, { env, fetcher });
  assert.equal(result.qualificationSha256, approved);
  assert.equal(result.verified, false);
  assert.equal(result.cloudQualified, false);
  assert.equal(result.quorumReleaseSha256, env.QUORUM_APPROVED_SHA256);
  assert.ok(!JSON.stringify(result).includes(scope.projectId));
  await assert.rejects(qualifyAzure([...args, '--live'], { env, fetcher }), /approvals/);
  await assert.rejects(
    qualifyAzure([...args, '--token', 'private'], { env, fetcher }),
    (error) => !error.message.includes('private'),
  );
  assert.deepEqual(requests, []);
});

test('rejects retargeting, unexpected fields, path components and duplicate identities before live access', async (t) => {
  const { args, scope, approve, env, fetcher, requests } = qualification(t);
  const run = () => qualifyAzure([...args, '--live'], { env, fetcher });
  const original = { ...scope };
  const expected = env.AZURE_QUALIFICATION_APPROVED_SHA256;
  for (const patch of [
    { tenantId: randomUUID() },
    { dashboardSha256: '0'.repeat(64) },
    { intentReleaseSha256: '0'.repeat(64) },
    { quorumReleaseSha256: undefined },
    { viewerUserId: scope.ownerUserId },
    { outsiderUserId: scope.viewerUserId },
    { purpose: 'production' },
    { intentId: '../other' },
    { url: 'https://other.invalid' },
  ]) {
    Object.assign(scope, patch);
    approve();
    await assert.rejects(run(), /approvals/);
    Object.assign(scope, original);
  }
  delete scope.url;
  scope.projectId = randomUUID();
  approve();
  env.AZURE_QUALIFICATION_APPROVED_SHA256 = expected;
  await assert.rejects(run(), /approvals/);
  assert.deepEqual(requests, []);
});

test('all delegated tokens must be private, distinct and tenant-bound before even an anonymous probe', async (t) => {
  const { args, env, requests, fetcher, claims } = qualification(t);
  const run = () => qualifyAzure([...args, '--live'], { env, fetcher });
  const viewer = env.AZURE_QUALIFICATION_VIEWER_TOKEN_FILE;
  chmodSync(viewer, 0o640);
  await assert.rejects(run(), /delegated API tokens/);
  chmodSync(viewer, 0o600);
  env.AZURE_QUALIFICATION_VIEWER_TOKEN_FILE = env.AZURE_SMOKE_ACCESS_TOKEN_FILE;
  await assert.rejects(run(), /delegated API tokens/);
  env.AZURE_QUALIFICATION_VIEWER_TOKEN_FILE = viewer;
  const wrong = Buffer.from(JSON.stringify({ ...claims, tid: randomUUID() })).toString('base64url');
  writeFileSync(viewer, 'fixture.' + wrong + '.signature');
  await assert.rejects(run(), /delegated API tokens/);
  assert.deepEqual(requests, []);
});

test('requires the exact active deployment and connected owner before exercising the application', async (t) => {
  const { args, env, scope, approve, state, fetcher, requests } = qualification(t);
  const run = () => qualifyAzure([...args, '--live'], { env, fetcher });
  delete env.QUORUM_APPROVED_SHA256;
  delete scope.quorumReleaseSha256;
  approve();
  await assert.rejects(run(), /active dashboard release/);
  delete state.quorum;
  state.status = 'revoked';
  await assert.rejects(run(), /owner Copilot consent/);
  assert.ok(!requests.some((url) => url.endsWith('/auth/me')));
});
