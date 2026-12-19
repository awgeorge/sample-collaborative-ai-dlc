import { randomBytes, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { readHttpJson } from '../lambda/shared/platform/http.js';
import { poolTarget, workerNetworkProfile } from './azure-release-registry.mjs';

// Run only under the verifier's maintenance lock after the release tool
// has checked the live pool, stopped sites, closed admission and empty hub.
// No signing key, operator-supplied URL or user material enters this flow.
export async function verifyWorkerIsolation(role, binding, credential, fetcher) {
  if (role !== 'intent' && role !== 'quorum') throw new Error('Unknown worker');
  const profile = workerNetworkProfile(binding);
  poolTarget(binding, binding.worker_digest, role);
  const nonce = randomBytes(32).toString('hex');
  const identifier = randomUUID();
  const signal = AbortSignal.timeout(60000);
  const access = await credential.getToken('https://dynamicsessions.io/.default', {
    abortSignal: signal,
  });
  if (!access?.token) throw new Error('Missing verifier session credential');
  const post = (path, deadline, headers = {}) => {
    deadline.throwIfAborted();
    const url = new URL(path, binding.pool_origin);
    url.searchParams.set('identifier', identifier);
    return fetcher(url.href, {
      method: 'POST',
      cache: 'no-store',
      redirect: 'error',
      signal: deadline,
      headers: { Authorization: 'Bearer ' + access.token, ...headers },
    });
  };
  let stopped;
  try {
    const response = await post('/' + role + '/isolation', signal, {
      'X-Worker-Qualification': nonce,
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      throw new Error('Worker isolation unavailable');
    }
    const result = await readHttpJson(response, 2048);
    if (
      !isDeepStrictEqual(result, {
        version: 1,
        role,
        nonce,
        profile,
        publicKeySha256: binding.pool_settings.public_key_sha256,
        nonRoot: true,
        metadataBlocked: true,
        storageBlocked: true,
        externalBlocked: true,
        otherPlanBlocked: true,
        registryPrivate: true,
        githubReachable: true,
        copilotReachable: true,
        ...(role === 'intent' && { gatewayPrivate: true, brokerPrivate: true }),
      })
    )
      throw new Error('Unexpected isolation evidence');
    const reuse = await post('/' + role + '/challenge', signal);
    await reuse.body?.cancel();
    if (reuse.status !== (role === 'intent' ? 403 : 409))
      throw new Error('Qualification session was reusable');
  } finally {
    // An interrupted response may have allocated the session. Do not reuse
    // an aborted signal or ever stop an ID returned by an inventory.
    stopped = await post(
      '/.management/stopSession?api-version=2025-02-02-preview',
      AbortSignal.timeout(10000),
    );
    await stopped.body?.cancel();
  }
  if (!stopped.ok) throw new Error('Failed to retire qualification session');
  return {
    version: 1,
    workerDigest: binding.worker_digest,
    copilotEgress: binding.pool_settings.copilot_egress,
  };
}
