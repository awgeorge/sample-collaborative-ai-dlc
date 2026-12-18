import { intentRoutes } from '../shared/platform/azure/intent-routes.js';
import { verifyGatewayGrant } from '../shared/gateway-grant.js';
import { createCopilotLeaseIssuer } from '../shared/platform/copilot-authorization.js';
import { createCopilotAuthorizationRepository } from '../shared/platform/postgres/copilot-authorizations.js';
import { createIntentCopilotAuthorization } from '../shared/platform/postgres/intent-copilot.js';
import { readHttpJson } from '../shared/platform/http.js';
import { requireFields } from '../shared/platform/contracts.js';

const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
const deny = (status = 403) => ({ status, headers, body: '{}' });

// Private worker host only. No cookies, CORS, browser sessions or identity
// selectors. The claim is independent of the stage grant forwarded to MCP.
export function createIntentCopilotApi({
  pool,
  binding,
  oauthClientId,
  publicKeyFor,
  secrets,
  now = Date.now,
}) {
  const issue = createCopilotLeaseIssuer({
    repository: createCopilotAuthorizationRepository(pool),
    secrets,
    now,
    ...createIntentCopilotAuthorization({ pool, binding, oauthClientId, now }),
  });
  return async (request) => {
    const url = new URL(request.url);
    if (request.method !== 'POST' || url.pathname !== '/api/' + intentRoutes.copilot || url.search)
      return deny(404);
    if (['authorization', 'origin', 'cookie'].some((header) => request.headers.has(header)))
      return deny();
    try {
      const input = await readHttpJson(request, 8192);
      requireFields(input, ['grant', 'claim']);
      if (typeof input.claim !== 'string' || !/^[0-9a-f]{64}$/.test(input.claim)) return deny();
      const scope = await verifyGatewayGrant(input.grant, { publicKeyFor, now });
      if (
        scope.mode !== 'stage' ||
        !scope.stageCallbackId ||
        !scope.orchestratorRunId ||
        !scope.stageId ||
        Boolean(scope.unitSlug) !== (scope.sectionIndex !== null) ||
        request.signal?.aborted
      )
        return deny();
      const lease = await issue({ scope, claim: input.claim });
      return request.signal?.aborted
        ? deny()
        : { status: 200, headers, body: JSON.stringify(lease) };
    } catch {
      return deny();
    }
  };
}
