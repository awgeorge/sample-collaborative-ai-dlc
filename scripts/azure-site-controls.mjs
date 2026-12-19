import { management } from './azure-release-identity.mjs';
import { deploymentOutcome } from './deploy-azure-functions.mjs';

// Restrict management requests to the approved resources. Recheck the
// maintenance fence after acquiring a token and before every write.
export function siteManagement(request, sites) {
  async function arm(site, suffix = '', method = 'GET', properties, beforeWrite) {
    const signal = AbortSignal.timeout(60000);
    const { token } = await request.credential.getToken(management + '/.default', {
      abortSignal: signal,
    });
    if (beforeWrite) await beforeWrite();
    const response = await request.fetcher(
      management + site.id + suffix + '?api-version=2025-05-01',
      {
        method,
        signal,
        redirect: 'error',
        cache: 'no-store',
        headers: {
          Authorization: 'Bearer ' + token,
          ...(properties && { 'Content-Type': 'application/json' }),
        },
        body: properties ? JSON.stringify({ properties }) : undefined,
      },
    );
    if (!response.ok) throw new Error('Host operation failed for ' + site.target);
    if (!beforeWrite) return response.json();
  }

  async function registered(site, expected) {
    const data = await arm(site, '/functions');
    if (!Array.isArray(data.value) || data.nextLink)
      throw new Error('Incomplete function registration inventory');
    if (data.value.length === 0) return false;
    return (
      data.value.length === expected.length &&
      expected.every((name) =>
        data.value.some(
          (entry) =>
            entry.id?.toLowerCase() === (site.id + '/functions/' + name).toLowerCase() &&
            entry.properties?.isDisabled === false,
        ),
      )
    );
  }

  async function verifyOperations(operations, partial = false) {
    for (const [index, { operation }] of operations.entries()) {
      const status = (await arm(sites[index], '/deploymentStatus/' + operation)).properties;
      const outcome = deploymentOutcome(status, operation);
      if (outcome !== true && !(partial && outcome === false && index === operations.length - 1))
        throw new Error('Unverified deployment operation');
    }
  }

  return { arm, registered, verifyOperations };
}
