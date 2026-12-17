import { createQuorumCallerVerifier } from '../shared/platform/azure/identity.js';
import { createCopilotAuthorization } from '../shared/platform/copilot-authorization.js';
import { readHttpJson } from '../shared/platform/http.js';

const reply = (status) => ({ status, headers: { 'Cache-Control': 'no-store' } });

// Private model host only. Never attach this to the browser consent catch-all.
// The isolated runner receives only an invocation lease and a single prompt.
export function createQuorumModelApi({
  identity,
  activities,
  copilot,
  invokeIsolated,
  now = Date.now,
}) {
  if (typeof invokeIsolated !== 'function')
    throw new TypeError('An isolated Copilot runner is required');
  const verify = createQuorumCallerVerifier(identity);
  const authorization = createCopilotAuthorization({
    ...copilot,
    now,
    authorizeInvocation: activities.authorizeQuorumInvocation,
  });
  return async (request) => {
    if (request.method !== 'POST' || new URL(request.url).pathname !== '/api/quorum/invoke')
      return reply(404);
    if (!(await verify(request.headers.get('authorization')))) return reply(403);
    try {
      const grant = await readHttpJson(request, 4 * 1024 * 1024);
      const lease = await authorization.lease(grant);
      // Recheck the actor and atomically consume the claim after redeeming
      // the secret, before any model invocation can start.
      await activities.startQuorumInvocation(grant);
      const timeoutMs = lease.expiresAt - now();
      if (timeoutMs <= 0) return reply(409);
      const result = await invokeIsolated({
        lease,
        timeoutMs,
        signal: AbortSignal.timeout(timeoutMs),
        model: grant.model,
        prompt: grant.prompt,
        idempotencyKey: grant.idempotencyKey,
      });
      if (lease.expiresAt <= now()) return reply(409);
      const exposed =
        typeof result?.text === 'string' && result.text.includes(lease.material.value);
      await activities.finishQuorumInvocation(grant, exposed ? { ok: false } : result);
      return reply(204);
    } catch (error) {
      // No raw provider errors, model content or lease material on the wire.
      return reply(error?.statusCode === 403 ? 403 : error?.statusCode === 409 ? 409 : 503);
    }
  };
}
