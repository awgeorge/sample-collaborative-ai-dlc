import { hash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { dashboardConfiguration } from '../frontend/package-azure.mjs';
import { readHttpBytes, readHttpJson } from '../lambda/shared/platform/http.js';
import { readPlatformJsonFile } from './platform-json.mjs';

const digest = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

// This is a delegated token for the application API. Never fall back to
// a deployment assertion, managed identity or a command-line argument.
export async function readToken(file, frontend) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.mode & 0o077 || stat.size < 1 || stat.size > 16384)
      throw new Error('Expected an owner-only access token file');
    const bytes = Buffer.alloc(16385);
    const { bytesRead } = await handle.read(bytes);
    if (bytesRead !== stat.size) throw new Error('Access token file changed');
    const token = bytes.toString('utf8', 0, bytesRead).trim();
    const jwt = /^[A-Za-z0-9_-]+\.([A-Za-z0-9_-]+)\.[A-Za-z0-9_-]+$/.exec(token);
    // Reject accidental cross-tenant or wrong-resource credentials before
    // sending. Authentication and signature verification belong to the API.
    const claims = JSON.parse(Buffer.from(jwt[1], 'base64url').toString('utf8'));
    const [audience, scope] = frontend.VITE_ENTRA_API_SCOPE.slice('api://'.length).split('/');
    if (
      claims.tid !== frontend.VITE_ENTRA_TENANT_ID ||
      claims.aud !== audience ||
      claims.ver !== '2.0' ||
      !Number.isSafeInteger(claims.exp) ||
      claims.exp * 1000 <= Date.now() ||
      typeof claims.scp !== 'string' ||
      !claims.scp.split(' ').includes(scope)
    )
      throw new Error('Expected a delegated dashboard API token');
    return token;
  } finally {
    await handle.close();
  }
}

export async function readDashboardApproval(file, env) {
  const receipt = await readPlatformJsonFile(file, {
    kind: 'dashboard smoke receipt',
    code: 'INVALID_DASHBOARD',
    maxBytes: 65536,
  });
  if (
    receipt.sha256 !== env.AZURE_SMOKE_DASHBOARD_SHA256 ||
    receipt.value.version !== 1 ||
    !digest(env.INTENT_APPROVED_SHA256) ||
    (env.QUORUM_APPROVED_SHA256 !== undefined && !digest(env.QUORUM_APPROVED_SHA256))
  )
    throw new Error('Missing dashboard approvals');
  const config = dashboardConfiguration(receipt.value.binding);
  const files = receipt.value.assets;
  const names = Object.keys(files);
  if (
    config.frontend.VITE_ENTRA_TENANT_ID !== env.AZURE_TENANT_ID ||
    !names.includes('index.html') ||
    !names.some((n) => n.endsWith('.js')) ||
    !names.some((n) => n.endsWith('.css')) ||
    names.length > 64 ||
    names.some(
      (n) =>
        !digest(files[n]) || (n !== 'index.html' && !/^assets\/[a-zA-Z0-9_-]+\.(js|css)$/.test(n)),
    )
  )
    throw new Error('Invalid dashboard deployment');
  return {
    frontend: config.frontend,
    routes: receipt.value.binding.routes,
    assets: files,
    sha256: receipt.sha256,
  };
}

function validAssetType(name, headers) {
  const mime = headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  if (name === 'index.html') return mime === 'text/html';
  if (name.endsWith('.css')) return mime === 'text/css';
  return mime === 'application/javascript' || mime === 'text/javascript';
}

export async function smokeDashboard(file, check, { env, fetcher = fetch }) {
  const approval = await check('dashboard approval', () => readDashboardApproval(file, env));
  const token = await check('delegated API token', () =>
    readToken(env.AZURE_SMOKE_ACCESS_TOKEN_FILE, approval.frontend),
  );
  return verifyDashboard(approval, token, check, { env, fetcher });
}

function request(fetcher, url, deadline, headers = {}, body) {
  return fetcher(url, {
    method: body === undefined ? 'GET' : 'POST',
    ...(body !== undefined && { body: JSON.stringify(body) }),
    cache: 'no-store',
    redirect: 'error',
    credentials: 'omit',
    headers,
    signal: AbortSignal.any([deadline, AbortSignal.timeout(15000)]),
  });
}

export function dashboardApi(
  frontend,
  token,
  fetcher = fetch,
  deadline = AbortSignal.timeout(120000),
) {
  const origin = frontend.VITE_APP_ORIGIN;
  return async function api(path, { status = 200, body: input } = {}) {
    const response = await request(
      fetcher,
      frontend.VITE_API_BASE_URL + '/' + path,
      deadline,
      {
        Origin: origin,
        ...(status !== 401 && { Authorization: 'Bearer ' + token }),
        ...(input !== undefined && { 'Content-Type': 'application/json' }),
      },
      input,
    );
    if (
      response.status !== status ||
      response.headers.get('access-control-allow-origin') !== origin ||
      !response.headers
        .get('cache-control')
        ?.split(/\s*,\s*/)
        .includes('no-store')
    )
      throw new Error('Unexpected API response');
    const body = await readHttpJson(response, 65536);
    if (
      status === 401 &&
      (response.headers.get('www-authenticate') !== 'Bearer' || body.code !== 'UNAUTHENTICATED')
    )
      throw new Error('Expected an authentication challenge');
    return body;
  };
}

export async function verifyActiveRelease(api, env, exact = false) {
  const body = await api('platform/readiness');
  if (
    body.provider !== 'azure' ||
    body.ready !== true ||
    body.cloudQualified !== false ||
    body.intentReleaseSha256 !== env.INTENT_APPROVED_SHA256 ||
    ((exact || env.QUORUM_APPROVED_SHA256 !== undefined) &&
      body.quorumReleaseSha256 !== env.QUORUM_APPROVED_SHA256)
  )
    throw new Error('Unexpected release');
}

export async function verifyDashboard(
  { frontend, assets, sha256 },
  token,
  check,
  { env, fetcher = fetch, exact = false },
) {
  const deadline = AbortSignal.timeout(120000);
  const origin = frontend.VITE_APP_ORIGIN;
  const documents = frontend.VITE_YJS_SERVER_URL.replace(/^wss:/, 'https:');
  const api = dashboardApi(frontend, token, fetcher, deadline);
  const get = (url) => request(fetcher, url, deadline);
  await check('dashboard assets', async () => {
    for (const [name, expected] of Object.entries(assets)) {
      const response = await get(origin + '/' + (name === 'index.html' ? '' : name));
      if (
        response.status !== 200 ||
        !validAssetType(name, response.headers) ||
        hash('sha256', await readHttpBytes(response, 16 * 1024 * 1024)) !== expected
      )
        throw new Error('Unexpected dashboard bytes');
    }
  });
  await check('Yjs readiness', async () => {
    const response = await get(documents + '/readyz');
    if (response.status !== 200 || (await readHttpBytes(response, 32)).toString() !== 'ok')
      throw new Error('Document server unavailable');
  });
  const readiness = 'platform/readiness';
  const consent = 'agent-auth/copilot/status';
  await check('API and broker authentication', async () => {
    await api(readiness, { status: 401 });
    await api(consent, { status: 401 });
  });
  await check('platform capabilities', async () => {
    const body = await api('platform/capabilities');
    if (
      body.provider !== 'azure' ||
      body.executionEnabled !== true ||
      body.cloudQualified !== false ||
      !Array.isArray(body.capabilities) ||
      ![
        'identity.entra-workforce-v1',
        'blob.immutable-v1',
        'realtime.web-pubsub-v1',
        'collaboration.business-drafts-v1',
      ].every((name) => body.capabilities.includes(name))
    )
      throw new Error('Incomplete platform');
  });
  const connected = await check('consent broker', async () => {
    const body = await api(consent);
    if (
      !['connected', 'not-connected', 'revoked', 'reconnect-required'].includes(body.status) ||
      !Number.isSafeInteger(body.revision) ||
      body.revision < 0
    )
      throw new Error('Unexpected consent response');
    return body.status === 'connected';
  });
  await check('active dashboard release', () => verifyActiveRelease(api, env, exact));
  return {
    sha256,
    assetsVerified: Object.keys(assets).length,
    copilotConnected: connected,
    intentReleaseSha256: env.INTENT_APPROVED_SHA256,
    ...(env.QUORUM_APPROVED_SHA256 && { quorumReleaseSha256: env.QUORUM_APPROVED_SHA256 }),
  };
}
