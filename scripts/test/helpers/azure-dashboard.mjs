import {
  deploymentDigest,
  intentDashboardDigest,
  quorumDashboardDigest,
} from '../../azure-deployment-evidence.mjs';
import assert from 'node:assert/strict';
import { hash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createAzureApi } from '../../../lambda/azure-api/http.js';
import { createCopilotBrokerApi } from '../../../lambda/azure-broker/http.js';
import { smokeAzure } from '../../azure-smoke.mjs';

const origin = 'https://dashboard.example.test';
const docs = 'aidlctest-yjs.private.region.azurecontainerapps.io';
const sha = (bytes) => hash('sha256', bytes);

export function dashboard(
  t,
  { tenant = randomUUID(), audience = randomUUID(), scope = 'access', application } = {},
) {
  const cwd = mkdtempSync(path.join(tmpdir(), 'dashboard smoke '));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const file = path.join(cwd, 'smoke.json');
  const tokenFile = path.join(cwd, 'delegated');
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
        VITE_ENTRA_API_SCOPE: 'api://' + audience + '/' + scope,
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
    scp: scope,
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
  const identity = application?.identity ?? {
    async validateAccessToken(value) {
      assert.equal(value, token);
      return { userId: 'private-user' };
    },
  };
  const state = { authenticated: [], checks: 0, status: 'connected' };
  const platform = {
    ...application,
    identity,
    capabilities: [
      'identity.entra-workforce-v1',
      'realtime.web-pubsub-v1',
      'blob.immutable-v1',
      'collaboration.business-drafts-v1',
    ],
    controllerActivities: {
      intentWorkflow: {
        drafts: { route: sha('route'), supports: () => true },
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
    if (!application) assert.equal(options.method, 'GET');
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
    claims,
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

export function qualification(t, options = {}) {
  const fixture = dashboard(t, options);
  const { env, file, claims, state } = fixture;
  const input = path.join(path.dirname(file), 'qualification.json');
  const scope = {
    version: 1,
    purpose: 'disposable-draft',
    tenantId: env.AZURE_TENANT_ID,
    dashboardSha256: env.AZURE_SMOKE_DASHBOARD_SHA256,
    intentReleaseSha256: env.INTENT_APPROVED_SHA256,
    quorumReleaseSha256: sha('approved Quorum'),
    projectId: randomUUID(),
    intentId: randomUUID(),
    ownerUserId: randomUUID(),
    viewerUserId: randomUUID(),
    outsiderUserId: randomUUID(),
  };
  state.quorum = env.QUORUM_APPROVED_SHA256 = scope.quorumReleaseSha256;
  function approve() {
    const bytes = JSON.stringify(scope);
    writeFileSync(input, bytes);
    env.AZURE_QUALIFICATION_APPROVED_SHA256 = sha(bytes);
  }
  approve();
  for (const role of ['VIEWER', 'OUTSIDER']) {
    const target = path.join(path.dirname(file), role);
    env['AZURE_QUALIFICATION_' + role + '_TOKEN_FILE'] = target;
    const payload = Buffer.from(JSON.stringify({ ...claims, sub: role })).toString('base64url');
    writeFileSync(target, 'fixture.' + payload + '.signature', { mode: 0o600 });
  }
  return { ...fixture, scope, approve, args: ['--binding', file, '--file', input] };
}

export function deploymentEvidence({ env, receipt, file, args }, { isolation = false } = {}) {
  env.AZURE_BOOTSTRAP_APPROVED_SHA256 = sha('seed');
  env.AZURE_SUBSCRIPTION_ID = randomUUID();
  const deploymentSha256 = deploymentDigest({
    tenant_id: env.AZURE_TENANT_ID,
    subscription_id: env.AZURE_SUBSCRIPTION_ID,
    prefix: 'aidlctest',
  });
  const checked = {
    verifiedAt: new Date().toISOString(),
    deploymentSha256,
    verified: true,
    cloudQualified: false,
  };
  const active = { ...checked, revision: 'a'.repeat(40), state: 'active', queuesChecked: 5 };
  const evidence = {
    seed: {
      ...checked,
      stage: 'seed',
      checks: ['methodology blobs'],
      sha256: env.AZURE_BOOTSTRAP_APPROVED_SHA256,
      objectsVerified: 5,
    },
    intent: {
      ...active,
      stage: 'intent',
      checks: ['intent admission and host state'],
      sha256: env.INTENT_APPROVED_SHA256,
      dashboardRouteSha256: intentDashboardDigest(
        origin,
        receipt.binding.frontend.VITE_ENTRA_API_SCOPE,
      ),
    },
    quorum: {
      ...active,
      stage: 'quorum',
      checks: ['stable Quorum journal'],
      sha256: env.QUORUM_APPROVED_SHA256,
      dashboardRouteSha256: quorumDashboardDigest(
        'aidlctest-api.region.azurewebsites.net',
        'aidlctest-broker.region.azurewebsites.net',
      ),
    },
  };
  const target = path.join(path.dirname(file), 'evidence.json');
  args.push('--deployment', target);
  if (isolation) {
    args.push('--require-isolation');
    for (const role of ['intent', 'quorum']) {
      evidence[role].poolSha256 = sha(role + '-pool');
      evidence[role].workerDigest = 'sha256:' + sha(role);
      evidence[role].copilotEgress = 'business';
      evidence[role + '-isolation'] = {
        ...evidence[role],
        state: 'isolation',
        checks: ['worker isolation and session retirement'],
        isolation: { version: 1, workerDigest: 'sha256:' + sha(role), copilotEgress: 'business' },
      };
    }
  }
  function seal(input = evidence) {
    const bytes = JSON.stringify(input);
    writeFileSync(target, bytes);
    env.AZURE_DEPLOYMENT_EVIDENCE_SHA256 = sha(bytes);
  }
  seal();
  return { evidence, seal };
}
