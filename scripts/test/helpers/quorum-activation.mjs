import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { settingsDigest } from '../../quorum-site-controls.mjs';
import { drainBinding } from './quorum-restore.mjs';

// Wrap the normal deployment fixture after publication. Only the ARM site
// controls and the advisory-lock connection change for managed activation.
export function managedSites(options, state, receipt) {
  const { binding, fetcher } = options;
  const verifier = drainBinding(binding);
  const control = randomUUID(),
    broker = randomUUID(),
    model = randomUUID();
  const common = {
    PLATFORM_PROVIDER: 'azure',
    ENTRA_TENANT_ID: binding.tenant_id,
    ENTRA_API_AUDIENCE: randomUUID(),
    COPILOT_OAUTH_CLIENT_ID: 'github',
    AzureWebJobsStorage__credential: 'managedidentity',
  };
  const dispatch = {
    AZURE_QUORUM_ENABLED: 'false',
    AZURE_CONTROL_CLIENT_ID: control,
    QUORUM_MODEL_AUDIENCE: randomUUID(),
    QUORUM_SESSION_POOL_ORIGIN: binding.pool_origin,
    QUORUM_SESSION_SIGNING_KEY_ID:
      'https://aidlctest-broker.vault.azure.net/keys/quorum-sessions/' + 'a'.repeat(32),
  };
  const tokenVault = 'https://aidlctest-tokens.vault.azure.net/';
  const application = 'https://dashboard.example.test';
  const settings = {
    'azure-quorum': {
      ...common,
      ...dispatch,
      AzureWebJobsStorage__clientId: model,
      AZURE_QUORUM_CLIENT_ID: model,
      AZURE_BROKER_CLIENT_ID: broker,
      AZURE_POSTGRES_URL: 'postgres://aidlctest-quorum@' + verifier.database_host + '/aidlc',
      QUORUM_HUB_NAME: verifier.hub_name,
      QUORUM_STORAGE_ACCOUNT: verifier.storage_account,
      AZURE_COPILOT_TOKEN_VAULT_URL: tokenVault,
    },
    'azure-broker': {
      ...common,
      AzureWebJobsStorage__clientId: broker,
      AZURE_BROKER_CLIENT_ID: broker,
      APPLICATION_ORIGIN: application,
      AZURE_COPILOT_TOKEN_VAULT_URL: tokenVault,
    },
    'azure-api': {
      ...common,
      ...dispatch,
      AzureWebJobsStorage__clientId: control,
      AZURE_POSTGRES_URL: 'postgres://aidlctest-control@' + verifier.database_host + '/aidlc',
      QUORUM_MODEL_ORIGIN: 'https://aidlctest-quorum.region.azurewebsites.net',
      APPLICATION_ORIGIN: application,
      AZURE_WEB_PUBSUB_ENDPOINT: 'https://events.example.test',
      AzureFunctionsJobHost__extensions__durableTask__hubName: verifier.hub_name,
      AzureFunctionsJobHost__extensions__durableTask__storageProvider__connectionName:
        'QuorumStorage',
      QuorumStorage__credential: 'managedidentity',
      QuorumStorage__clientId: control,
      QuorumStorage__blobServiceUri: 'https://aidlctestqjobs.blob.core.windows.net/',
      QuorumStorage__queueServiceUri: 'https://aidlctestqjobs.queue.core.windows.net/',
      QuorumStorage__tableServiceUri: 'https://aidlctestqjobs.table.core.windows.net/',
    },
  };
  const functions = {
    'azure-api': [
      'platform-api',
      'quorum-edit-v1',
      'quorum-check-v1',
      'quorum-work-v1',
      'quorum-signals',
      'quorum-deadlines',
      'discussion-file-cleanup',
      'application-events',
    ],
    'azure-quorum': ['quorum-model'],
    'azure-broker': ['copilot-consent'],
  };
  const pins = {
    drain_client_id: verifier.client_id,
    publisher_id: randomUUID(),
    route_sha256: binding.pool_settings.route_sha256,
    sites: Object.fromEntries(
      Object.entries(settings).map(([target, base]) => [
        target,
        {
          hostname: target.replace('azure-', 'aidlctest-') + '.region.azurewebsites.net',
          settings_sha256: settingsDigest(base),
        },
      ]),
    ),
  };
  const writes = [],
    running = new Set();
  Object.assign(state, { admitted: null, writes, running, settings, pins });
  Object.assign(options.env, {
    QUORUM_RELEASES_ENABLED: 'true',
    QUORUM_ACTIVATION_ENABLED: 'true',
    QUORUM_RELEASE_FROM: receipt.sha256,
    QUORUM_APPROVED_SHA256: receipt.sha256,
    QUORUM_RELEASE_BINDING: JSON.stringify(binding),
    QUORUM_CANDIDATE_REVISION: receipt.revision,
    QUORUM_JOURNAL_ANCHOR: JSON.stringify(receipt.journal_anchor),
    QUORUM_ACTIVATION_BINDING: JSON.stringify(pins),
    AZURE_TENANT_ID: binding.tenant_id,
    AZURE_CLIENT_ID: binding.client_id,
    AZURE_SUBSCRIPTION_ID: binding.subscription_id,
  });
  options.drainDatabase = async (_, __, work) =>
    work(
      async () => state.counts,
      async () => state.admitted,
      async (from, to) => {
        assert.equal(from, state.admitted);
        state.admitted = to;
        writes.push(to ? 'open' : 'close');
      },
    );
  options.fetcher = async (url, request) => {
    const { hostname, pathname } = new URL(url);
    if (hostname.endsWith('.azurewebsites.net')) {
      const target = Object.keys(pins.sites).find((name) => pins.sites[name].hostname === hostname);
      assert.ok(running.has(target));
      assert.equal(request.headers, undefined);
      assert.equal(request.body, undefined);
      assert.equal(request.credentials, 'omit');
      assert.equal(request.redirect, 'error');
      assert.equal(request.cache, 'no-store');
      if (state.badProbe === target) return Response.redirect('https://example.invalid');
      const headers = { 'Cache-Control': 'no-store' };
      if (target === 'azure-quorum') {
        assert.equal(pathname, '/api/quorum/invoke');
        assert.equal(request.method, 'POST');
        return new Response(null, { status: 403, headers });
      }
      assert.equal(request.method, 'GET');
      assert.equal(
        pathname,
        target === 'azure-api' ? '/api/platform/readiness' : '/api/agent-auth/copilot/status',
      );
      return Response.json(
        { code: 'UNAUTHENTICATED' },
        { status: 401, headers: { ...headers, 'WWW-Authenticate': 'Bearer' } },
      );
    }
    const site = Object.entries(binding.sites).find(([, id]) => pathname.startsWith(id));
    if (!site) return fetcher(url, request);
    const [name, id] = site;
    const suffix = pathname.slice(id.length);
    assert.equal(hostname, 'management.azure.com');
    assert.equal(request.redirect, 'error');
    assert.equal(request.headers.Authorization, 'Bearer fixture');
    if (suffix === '') {
      const resource = await (await fetcher(url, request)).json();
      resource.properties.state = running.has(name) ? 'Running' : 'Stopped';
      return Response.json(resource);
    }
    if (suffix.startsWith('/deploymentStatus/')) return fetcher(url, request);
    if (suffix === '/config/appsettings/list') {
      assert.equal(request.method, 'POST');
      return Response.json({ properties: settings[name] });
    }
    if (suffix === '/functions') {
      assert.ok(running.has(name));
      return Response.json({
        value: functions[name].map((fn) => ({
          id: id + '/functions/' + fn,
          properties: { isDisabled: fn === state.disabled },
        })),
      });
    }
    assert.equal(state.admitted, null);
    if (suffix === '/config/appsettings') {
      assert.equal(request.method, 'PUT');
      assert.ok(!running.has(name));
      settings[name] = JSON.parse(request.body).properties;
    } else {
      assert.equal(request.method, 'POST');
      assert.ok(['/start', '/stop'].includes(suffix));
      if (suffix === '/start') running.add(name);
      else running.delete(name);
    }
    writes.push(name + suffix);
    state.afterWrite?.(name + suffix);
    return new Response(null, { status: 202 });
  };
}
