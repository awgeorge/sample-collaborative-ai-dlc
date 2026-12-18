import { functionTelemetry } from '../shared/platform/azure/telemetry.js';
import { app } from '@azure/functions';
import { intentHostConfiguration } from '../shared/platform/azure/intent-configuration.js';
import { intentRoutes } from '../shared/platform/azure/intent-routes.js';
import { createAzureGrantKeys } from '../shared/platform/azure/grants.js';
import { createEngineDataHttp } from '../shared/platform/engine-store-http.js';
import { createIntentMcpHttp } from '../shared/platform/intent-mcp-http.js';
import { createIntentCopilotAuthorization } from '../shared/platform/postgres/intent-copilot.js';
import { openIntentHost } from './intent-host.js';

function privatePost(route, handle) {
  return async (request) => {
    const url = new URL(request.url);
    if (
      request.method !== 'POST' ||
      url.pathname !== '/api/' + route ||
      url.search ||
      ['authorization', 'cookie', 'origin'].some((header) => request.headers.has(header))
    )
      return { status: 403, headers: { 'Cache-Control': 'no-store' }, body: '{}' };
    return handle(request);
  };
}

export function createIntentGatewayHandlers({ platform, pool, oauthClientId, publicKeyFor }) {
  const { authorizeEngine, authorizeAttachment } = createIntentCopilotAuthorization({
    pool,
    binding: platform.binding,
    oauthClientId,
  });
  return {
    engine: privatePost(
      intentRoutes.engine,
      createEngineDataHttp({
        ...platform,
        publicKeyFor,
        isRetired: platform.grants.isRetired,
        authorizeGrant: authorizeEngine,
        authorizeAttachment,
      }),
    ),
    mcp: privatePost(
      intentRoutes.mcp,
      createIntentMcpHttp({
        ...platform,
        pool,
        publicKeyFor,
        oauthClientId,
      }),
    ),
  };
}

export async function startIntentGateway(env, { pool: providedPool } = {}) {
  const config = intentHostConfiguration(env, 'GATEWAY');
  if (!config) return;
  await openIntentHost(
    { env, pool: providedPool, clientId: config.clientId },
    ({ platform, pool, credential }) => {
      const { publicKeyFor } = createAzureGrantKeys({ credential, keyId: config.keyId });
      const telemetry = functionTelemetry(app, 'aidlc-intent-gateway', env);
      const handlers = createIntentGatewayHandlers({
        platform,
        pool,
        publicKeyFor,
        oauthClientId: env.COPILOT_OAUTH_CLIENT_ID,
      });
      for (const [name, handler] of Object.entries(handlers))
        app.http('intent-' + name, {
          route: intentRoutes[name],
          methods: ['POST'],
          authLevel: 'anonymous',
          handler: telemetry.http('worker.' + name, handler),
        });
    },
  );
}

await startIntentGateway(process.env);
