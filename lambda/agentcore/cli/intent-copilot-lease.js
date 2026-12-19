import { readHttpJson } from '../../shared/platform/http.js';
import { requireCopilotEndpoint } from '../../shared/platform/intent-session.js';
import { normalizeCopilotLease } from '../../shared/platform/copilot-lease.js';

// A missing response may have consumed the claim. Never retry redemption,
// forward ambient credentials, or surface the broker response as an error.
export function createIntentCopilotClient({ endpoint, fetcher = fetch }) {
  requireCopilotEndpoint(endpoint);
  return async ({ grant, claim, deadline, signal }) => {
    try {
      signal.throwIfAborted();
      if (
        !Number.isSafeInteger(deadline) ||
        deadline <= Date.now() ||
        typeof claim !== 'string' ||
        !/^[0-9a-f]{64}$/.test(claim)
      )
        throw new Error();
      const response = await fetcher(endpoint, {
        method: 'POST',
        cache: 'no-store',
        redirect: 'error',
        credentials: 'omit',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ grant, claim }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
      });
      if (response.status !== 200) {
        await response.body?.cancel();
        throw new Error();
      }
      const lease = normalizeCopilotLease(await readHttpJson(response, 32768));
      if (
        signal.aborted ||
        lease.authorizationExpiresAt > deadline ||
        lease.expiresAt > Math.min(deadline, Date.now() + 300000)
      )
        throw new Error();
      return lease;
    } catch {
      throw new Error('Copilot authorization unavailable');
    }
  };
}
