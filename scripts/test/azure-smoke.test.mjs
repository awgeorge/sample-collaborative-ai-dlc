import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { hash, randomUUID } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createAzureApi } from '../../lambda/azure-api/http.js';
import { createCopilotBrokerApi } from '../../lambda/azure-broker/http.js';
import { runPublication } from '../azure-release-workflow.mjs';
import { preflightAzure } from '../azure-preflight.mjs';
import { smokeAzure } from '../azure-smoke.mjs';

const origin = 'https://dashboard.example.test';
const docs = 'aidlctest-yjs.private.region.azurecontainerapps.io';
const sha = (bytes) => hash('sha256', bytes);

function dashboard(t) {
  const cwd = mkdtempSync(path.join(tmpdir(), 'dashboard smoke '));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const file = path.join(cwd, 'smoke.json');
  const tokenFile = path.join(cwd, 'delegated');
  const audience = randomUUID(),
    tenant = randomUUID();
  const contents = {
    'index.html': 'approved HTML',
    'assets/index-1.js': 'approved JS',
    'assets/main.css': 'approved CSS',
  };
  const receipt = {
    version: 1,
    binding: {
      frontend: {
        VITE_AUTH_PROVIDER: 'entra',
        VITE_ENTRA_TENANT_ID: tenant,
        VITE_ENTRA_CLIENT_ID: randomUUID(),
        VITE_ENTRA_API_SCOPE: 'api://' + audience + '/access',
        VITE_APP_ORIGIN: origin,
        VITE_API_BASE_URL: origin + '/api',
        VITE_YJS_SERVER_URL: 'wss://' + docs,
        VITE_REALTIME_PROVIDER: 'azure-web-pubsub',
        VITE_COPILOT_CONSENT_ENABLED: 'true',
      },
      routes: {
        '/api/': 'https://aidlctest-api.region.azurewebsites.net',
        '/api/agent-auth/copilot/': 'https://aidlctest-broker.region.azurewebsites.net',
      },
      entra_redirect: origin + '/auth/callback',
      consent_redirect: origin + '/auth/copilot/callback',
    },
    assets: Object.fromEntries(Object.entries(contents).map(([name, bytes]) => [name, sha(bytes)])),
  };
  const env = {
    AZURE_TENANT_ID: tenant,
    INTENT_APPROVED_SHA256: sha('release'),
    AZURE_SMOKE_ACCESS_TOKEN_FILE: tokenFile,
  };
  function save() {
    const bytes = JSON.stringify(receipt);
    writeFileSync(file, bytes);
    env.AZURE_SMOKE_DASHBOARD_SHA256 = sha(bytes);
  }
  save();
  const claims = {
    tid: tenant,
    aud: audience,
    scp: 'access',
    exp: Math.floor(Date.now() / 1000) + 300,
    ver: '2.0',
  };
  function writeToken(extra = {}) {
    const encoded = Buffer.from(JSON.stringify({ ...claims, ...extra })).toString('base64url');
    const token = 'fixture.' + encoded + '.signature';
    writeFileSync(tokenFile, token, { mode: 0o600 });
    return token;
  }
  const token = writeToken();
  const identity = {
    async validateAccessToken(value) {
      assert.equal(value, token);
      return { userId: 'private-user' };
    },
  };
  const state = { authenticated: [], checks: 0, status: 'connected' };
  const platform = {
    identity,
    capabilities: [
      'identity.entra-workforce-v1',
      'realtime.web-pubsub-v1',
      'blob.immutable-v1',
      'collaboration.business-drafts-v1',
    ],
    controllerActivities: {
      intentWorkflow: {
        drafts: { route: sha('route') },
        start: () => assert.fail('unexpected execution'),
      },
    },
    verifyReadiness() {
      state.checks++;
      if (state.failed) throw new Error(token);
      return {
        intentReleaseSha256: state.release ?? env.INTENT_APPROVED_SHA256,
        quorumReleaseSha256: state.quorum,
      };
    },
  };
  const api = createAzureApi({ platform, origin });
  const broker = createCopilotBrokerApi({
    identity,
    origin,
    authorization: {
      status: () => ({ status: state.status, revision: 1, githubUserId: 'private-user' }),
    },
  });
  const requests = [];
  async function fetcher(url, options) {
    requests.push(url);
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'error');
    assert.equal(options.cache, 'no-store');
    assert.equal(options.credentials, 'omit');
    assert.ok(options.signal instanceof AbortSignal);
    const request = new Request(url, options);
    if (url === 'https://' + docs + '/readyz') {
      assert.equal(request.headers.has('authorization'), false);
      return new Response(state.documents ?? 'ok', { status: state.documentStatus ?? 200 });
    }
    const target = new URL(url);
    assert.equal(target.origin, origin);
    const route = target.pathname;
    if (!route.startsWith('/api/')) {
      assert.equal(request.headers.has('authorization'), false);
      const mime = {
        '/': 'text/html; charset=UTF-8',
        '/assets/main.css': 'text/css',
        '/assets/index-1.js': state.scriptType ?? 'application/javascript',
      };
      return new Response(contents[route.substring(1) || 'index.html'] ?? 'missing', {
        headers: { 'Content-Type': mime[route] },
      });
    }
    if (request.headers.has('authorization')) state.authenticated.push(route);
    const handle = route.startsWith('/api/agent-auth/copilot/') && !state.misroute ? broker : api;
    const response = await handle(request);
    return new Response(response.body, response);
  }
  const args = ['dashboard', '--binding', file, '--live'];
  const run = (transport = fetcher) => smokeAzure(args, { env, fetcher: transport });
  return {
    env,
    file,
    run,
    token,
    tokenFile,
    writeToken,
    receipt,
    save,
    state,
    requests,
    contents,
    platform,
    fetcher,
  };
}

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
