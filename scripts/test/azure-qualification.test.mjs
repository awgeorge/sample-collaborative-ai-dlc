import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmodSync, unlinkSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { qualifyAzure } from '../azure-qualification.mjs';
import { deploymentEvidence, qualification } from './helpers/azure-dashboard.mjs';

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

test('deployment mode binds the seed and each active host to one subscription and approved application', async (t) => {
  const fixture = qualification(t);
  const { args, env, fetcher, requests, approve, scope } = fixture;
  const { evidence, seal } = deploymentEvidence(fixture);
  const run = () => qualifyAzure(args, { env, fetcher });
  const result = await run();
  assert.equal(result.stage, 'deployment');
  assert.equal(result.verified, false);
  assert.equal(result.evidenceSha256, env.AZURE_DEPLOYMENT_EVIDENCE_SHA256);
  assert.equal(result.seedSha256, env.AZURE_BOOTSTRAP_APPROVED_SHA256);
  assert.equal(result.deploymentSha256, evidence.intent.deploymentSha256);
  await assert.rejects(qualifyAzure(args.slice(0, -2), { env, fetcher }), /--deployment/);
  const subscription = env.AZURE_SUBSCRIPTION_ID;
  env.AZURE_SUBSCRIPTION_ID = randomUUID();
  await assert.rejects(run(), /host evidence/);
  env.AZURE_SUBSCRIPTION_ID = subscription;
  delete env.QUORUM_APPROVED_SHA256;
  delete scope.quorumReleaseSha256;
  approve();
  await assert.rejects(run(), /host evidence/);
  seal({ seed: evidence.seed, intent: evidence.intent });
  assert.equal((await run()).stage, 'deployment');
  assert.deepEqual(requests, []);
});

test('rejects stale, mismatched or incomplete evidence before reading tokens or changing the draft', async (t) => {
  const fixture = qualification(t);
  const { args, env, fetcher, requests, tokenFile } = fixture;
  unlinkSync(tokenFile);
  const { evidence, seal } = deploymentEvidence(fixture);
  const run = () => qualifyAzure([...args, '--live'], { env, fetcher });
  delete env.AZURE_DEPLOYMENT_EVIDENCE_SHA256;
  await assert.rejects(run(), /host evidence/);
  env.AZURE_DEPLOYMENT_EVIDENCE_SHA256 = '1'.repeat(64);
  await assert.rejects(run(), /host evidence/);
  seal({ intent: evidence.intent, seed: evidence.seed });
  await assert.rejects(run(), /host evidence/);
  for (const [stage, patch] of [
    ['seed', { objectsVerified: 0 }],
    ['seed', { verifiedAt: new Date(Date.now() - 3600000).toISOString() }],
    ['intent', { verifiedAt: new Date(Date.now() + 3600000).toISOString() }],
    ['intent', { state: 'stopped' }],
    ['intent', { verified: false }],
    ['intent', { checks: ['release settings'] }],
    ['intent', { dashboardRouteSha256: '0'.repeat(64) }],
    ['intent', { queuesChecked: 0 }],
    ['quorum', { dashboardRouteSha256: evidence.intent.dashboardRouteSha256 }],
    ['quorum', { deploymentSha256: '0'.repeat(64) }],
    ['quorum', { sha256: evidence.intent.sha256 }],
    ['quorum', { revision: undefined }],
    ['quorum', { stage: 'intent' }],
  ]) {
    seal({ ...evidence, [stage]: { ...evidence[stage], ...patch } });
    await assert.rejects(run(), /host evidence/);
  }
  seal();
  await assert.rejects(run(), /delegated API tokens/);
  assert.deepEqual(requests, []);
});

test('optional deployment gate requires fresh pre-activation evidence from every exact worker pool', async (t) => {
  const fixture = qualification(t);
  const { args, env, fetcher, requests } = fixture;
  await assert.rejects(
    qualifyAzure([...args, '--require-isolation'], { env, fetcher }),
    /--deployment/,
  );
  const { evidence, seal } = deploymentEvidence(fixture, { isolation: true });
  const run = () => qualifyAzure(args, { env, fetcher });
  assert.equal((await run()).isolationReceipts, 2);
  const probe = evidence['intent-isolation'];
  for (const patch of [
    { state: 'active' },
    { poolSha256: evidence.quorum.poolSha256 },
    { revision: 'f'.repeat(40) },
    { verifiedAt: new Date(Date.now() - 3600000).toISOString() },
    { stage: 'quorum' },
    { queuesChecked: 7 },
    { isolation: { ...probe.isolation, copilotEgress: 'disabled' } },
    { isolation: { ...probe.isolation, copilotEgress: 'enterprise' } },
    { isolation: { ...probe.isolation, workerDigest: evidence.quorum.workerDigest } },
    { sha256: evidence.quorum.sha256 },
    { deploymentSha256: 'b'.repeat(64) },
  ]) {
    seal({ ...evidence, 'intent-isolation': { ...probe, ...patch } });
    await assert.rejects(run(), /host evidence/);
  }
  seal({
    ...evidence,
    intent: {
      ...evidence.intent,
      verifiedAt: new Date(Date.parse(probe.verifiedAt) - 1).toISOString(),
    },
  });
  await assert.rejects(run(), /host evidence/);
  seal({ ...evidence, 'quorum-isolation': undefined });
  await assert.rejects(run(), /host evidence/);
  assert.deepEqual(requests, []);
});
