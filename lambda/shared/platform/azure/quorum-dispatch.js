import { PlatformError } from '../contracts.js';

const unavailable = () =>
  new PlatformError('QUORUM_DISPATCH_PENDING', 'Quorum dispatch pending', 503);

// The private model host commits to the same database before acknowledging.
// Neither a success status nor a response body can substitute for that receipt.
export function createAzureQuorumDispatcher({
  activities,
  configuration,
  credential,
  fetcher = fetch,
}) {
  const { origin, audience } = configuration;
  return async ({
    scope,
    phase,
    artifactId,
    attempt,
    idempotencyKey,
    prompt,
    requestedCli,
    cliModels,
    timeoutMs,
  }) => {
    if (requestedCli !== 'copilot') throw unavailable();
    const request = {
      scope,
      phase,
      artifactId,
      attempt,
      idempotencyKey,
      prompt,
      model: cliModels?.copilot,
    };
    const start = performance.now();
    const claim = await activities.reserveQuorumDispatch(request, timeoutMs);
    if (claim.result) return claim.result;
    const remaining = Math.floor(claim.timeoutMs - (performance.now() - start));
    if (remaining < 1) throw unavailable();
    const signal = AbortSignal.timeout(remaining);
    try {
      const access = await credential.getToken('api://' + audience + '/.default', {
        abortSignal: signal,
      });
      if (!access?.token || signal.aborted) throw unavailable();
      const response = await fetcher(origin + '/api/quorum/invoke', {
        method: 'POST',
        redirect: 'error',
        cache: 'no-store',
        signal,
        headers: { Authorization: 'Bearer ' + access.token, 'Content-Type': 'application/json' },
        body: JSON.stringify(claim.grant),
      });
      await response.body?.cancel();
    } catch {
      // A transport failure may follow a successful commit. Always reconcile
      // by the original key and never log the raw request or token.
    }
    return activities.readQuorumResult(request);
  };
}
