import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { hash, randomUUID } from 'node:crypto';
import { chmodSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { runPublication } from '../azure-release-workflow.mjs';
import { preflightAzure } from '../azure-preflight.mjs';
import { dashboard } from './helpers/azure-dashboard.mjs';

const sha = (bytes) => hash('sha256', bytes);

test('dashboard preflight checks the receipt without needing a delegated token', async (t) => {
  const { env, file, requests } = dashboard(t);
  delete env.AZURE_SMOKE_ACCESS_TOKEN_FILE;
  const run = () => preflightAzure(['dashboard', '--binding', file], { env });
  const receipt = await run();
  assert.equal(receipt.offline, true);
  assert.equal(receipt.sha256, env.AZURE_SMOKE_DASHBOARD_SHA256);
  assert.equal(receipt.assets, 3);
  env.AZURE_TENANT_ID = randomUUID();
  await assert.rejects(run(), /dashboard smoke receipt/);
  assert.deepEqual(requests, []);
});

test('dashboard verifies reviewed assets, Yjs and both authenticated Functions through the private origin', async (t) => {
  const { run, state, token } = dashboard(t);
  const result = await run();
  assert.equal(result.verified, true);
  assert.equal(result.cloudQualified, false);
  assert.equal(result.assetsVerified, 3);
  assert.equal(result.copilotConnected, true);
  assert.equal(state.checks, 1);
  assert.deepEqual(state.authenticated, [
    '/api/platform/capabilities',
    '/api/agent-auth/copilot/status',
    '/api/platform/readiness',
  ]);
  assert.ok(!JSON.stringify(result).includes(token));
  assert.doesNotMatch(JSON.stringify(result), /private-user|https:/);
  state.status = 'not-connected';
  assert.equal((await run()).copilotConnected, false);
});

test('a shared dashboard can require both the active Intent and Quorum releases', async (t) => {
  const { run, env, state } = dashboard(t);
  env.QUORUM_APPROVED_SHA256 = sha('approved Quorum');
  await assert.rejects(run(), /active dashboard release/);
  state.quorum = sha('old Quorum');
  await assert.rejects(run(), /active dashboard release/);
  state.quorum = env.QUORUM_APPROVED_SHA256;
  assert.equal((await run()).quorumReleaseSha256, state.quorum);
});

test('invalid approvals, paths and delegated credentials fail before any request', async (t) => {
  const { env, run, requests, tokenFile, writeToken, receipt, save } = dashboard(t);
  env.AZURE_SMOKE_DASHBOARD_SHA256 = sha('unapproved');
  await assert.rejects(run(), /dashboard approval/);
  receipt.assets['../control.js'] = sha('other');
  save();
  await assert.rejects(run(), /dashboard approval/);
  delete receipt.assets['../control.js'];
  save();
  for (const change of [
    { aud: randomUUID() },
    { tid: randomUUID() },
    { exp: 1 },
    { scp: 'other' },
  ]) {
    writeToken(change);
    await assert.rejects(run(), /delegated API token/);
  }
  writeToken();
  chmodSync(tokenFile, 0o644);
  await assert.rejects(run(), /delegated API token/);
  assert.deepEqual(requests, []);
});

test('asset drift, liveness in place of readiness, redirects and missing challenges prevent bearer requests', async (t) => {
  const { run, state, contents, fetcher } = dashboard(t);
  contents['assets/index-1.js'] = 'stale JS';
  await assert.rejects(run(), /dashboard assets/);
  contents['assets/index-1.js'] = 'approved JS';
  state.scriptType = 'text/plain';
  await assert.rejects(run(), /dashboard assets/);
  state.scriptType = 'text/javascript; charset=utf-8';
  state.documents = 'alive';
  await assert.rejects(run(), /Yjs readiness/);
  state.documents = 'ok';
  state.documentStatus = 503;
  await assert.rejects(run(), /Yjs readiness/);
  state.documentStatus = 200;
  for (const failure of [Response.redirect('https://elsewhere.invalid'), Response.json({})]) {
    await assert.rejects(
      run((url, init) => (url.endsWith('/status') ? failure : fetcher(url, init))),
      /broker authentication/,
    );
  }
  assert.deepEqual(state.authenticated, []);
  assert.equal(state.checks, 0);
});

test('wrong consent routing, missing transports, stale admission or failed database reads cannot yield readiness', async (t) => {
  const { run, state, platform, token } = dashboard(t);
  state.misroute = true;
  await assert.rejects(run(), /consent broker/);
  state.misroute = false;
  state.release = sha('another-release');
  await assert.rejects(run(), /active dashboard release/);
  state.failed = true;
  await assert.rejects(run(), { message: 'Azure smoke check failed at active dashboard release' });
  platform.capabilities.pop();
  await assert.rejects(run(), /platform capabilities/);
  await assert.rejects(
    run(() => {
      throw new Error(token);
    }),
    { message: 'Azure smoke check failed at dashboard assets' },
  );
});

test('CLI requires explicit live mode and never echoes a supplied path or token', () => {
  const marker = 'private-smoke-input';
  const result = spawnSync(
    process.execPath,
    ['scripts/azure-smoke.mjs', 'dashboard', '--binding', marker],
    {
      env: { PATH: process.env.PATH, AZURE_SMOKE_ACCESS_TOKEN_FILE: marker },
      encoding: 'utf8',
    },
  );
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /Requires explicit --live/);
  assert.ok(!result.stderr.includes(marker));
});

test('protected manual smoke dispatch verifies the selected release without calling publication', async () => {
  for (const [name, state] of [
    ['intent', 'stopped'],
    ['intent', 'active'],
    ['intent', 'isolation'],
    ['quorum', 'isolation'],
    ['quorum', 'stopped'],
    ['quorum', 'active'],
  ]) {
    const profile = { name, label: name, publicationStages: [], historicalStage: () => false };
    const stage = 'smoke-' + state;
    const context = {
      eventName: 'workflow_dispatch',
      ref: 'refs/heads/main',
      sha: 'a'.repeat(40),
      payload: { inputs: { stage }, repository: { default_branch: 'main' } },
    };
    const prefix = name.toUpperCase();
    const env = {
      RUNNER_TEMP: '/runner',
      [prefix + '_APPROVED_SHA256']: sha('approved'),
      [prefix + '_CANDIDATE_REVISION']: 'b'.repeat(40),
    };
    const calls = [];
    const core = {
      getIDToken(audience) {
        calls.push(audience);
        return 'assertion';
      },
      summary: {
        addHeading(heading) {
          assert.equal(heading, 'Verified ' + name + ' ' + stage);
          return this;
        },
        addCodeBlock(body) {
          assert.deepEqual(JSON.parse(body), { verified: true });
          return this;
        },
        write() {
          calls.push('summary');
        },
      },
    };
    const run = (ctx, settings) =>
      runPublication(profile, core, ctx, settings, assert.fail, async (args, options) => {
        calls.push('smoke');
        assert.deepEqual(args, [name, state, path.join('/runner', name + '-candidate'), '--live']);
        assert.equal(options.env, env);
        assert.equal(await options.getAssertion(), 'assertion');
        return { verified: true };
      });
    await assert.rejects(run({ ...context, ref: 'refs/heads/other' }, env), /protected/);
    await assert.rejects(run({ ...context, eventName: 'push' }, env), /protected/);
    await assert.rejects(run(context, { ...env, [prefix + '_APPROVED_SHA256']: '' }), /protected/);
    assert.deepEqual(calls, []);
    await run(context, env);
    assert.deepEqual(calls, ['smoke', 'api://AzureADTokenExchange', 'summary']);
  }
});
