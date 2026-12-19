import { isDeepStrictEqual } from 'node:util';
import {
  drainTarget,
  federatedCredential,
  verifyReleaseIdentity,
} from './azure-release-identity.mjs';
import {
  checkPool,
  poolTarget,
  publishRegistryImage,
  registryTarget,
} from './azure-release-registry.mjs';
import { deployAzureFunctions, deploymentSites } from './deploy-azure-functions.mjs';
import { verifyQuorumRelease } from './package-quorum-release.mjs';
import { publishIntentRelease } from './publish-intent-release.mjs';
import { withVerifiedDrain } from './quorum-drain.mjs';
import {
  approvedAnchor,
  currentQuorumRelease,
  journalTarget,
  validatePoolSettings,
} from './quorum-release-journal.mjs';

// Smoke dispatches can address historical preparation runs. They never
// become publication stages or select a caller-provided command.
export function releaseSmokeState(name, stage) {
  if (stage === 'smoke-stopped' && (name === 'intent' || name === 'quorum')) return 'stopped';
  if (stage === 'smoke-active' && name === 'intent') return 'active';
}

export async function preflightQuorumSmoke({ binding, revision, approvedHash, directory, env }) {
  if (!approvedAnchor(env.QUORUM_JOURNAL_ANCHOR)) throw new Error('Missing current journal anchor');
  const registry = registryTarget(binding);
  deploymentSites(binding);
  journalTarget(binding);
  validatePoolSettings(binding.pool_settings);
  drainTarget(binding, JSON.parse(env.QUORUM_DRAIN_BINDING));
  const { release, image } = await verifyQuorumRelease(directory, revision, approvedHash);
  const pool = poolTarget(binding, release.worker_digest);
  return { registry, pool, release, image };
}

// Quorum release readiness in Actions targets the retained predecessor
// and its Terraform plan. Smoke checks the *current* stopped deployment.
async function stoppedQuorum(
  { binding, anchor, approvedHash, revision, directory },
  check,
  {
    env,
    credential,
    getAssertion,
    fetcher = fetch,
    registryTransport,
    journalTransport,
    drainCredential,
    drainDatabase,
    wait,
  },
) {
  const { registry, pool, release, image } = await check('Quorum candidate and routes', () =>
    preflightQuorumSmoke({ binding, revision, approvedHash, directory, env }),
  );
  const request = {
    credential: credential ?? federatedCredential(binding, env, getAssertion),
    fetcher,
    signal: AbortSignal.timeout(15 * 60 * 1000),
  };
  const { operations, verifyVersion } = await check('current Quorum journal', () =>
    currentQuorumRelease({
      binding,
      anchor,
      journalTransport,
      credential: request.credential,
      target: {
        sha256: approvedHash,
        revision,
        worker_digest: release.worker_digest,
        pool_origin: binding.pool_origin,
        pool_settings: binding.pool_settings,
      },
    }),
  );
  const verifyPool = () =>
    checkPool(
      binding,
      pool,
      registry.hostname + '/quorum-worker@' + release.worker_digest,
      request,
    );
  await check('Quorum registry and pool', async () => {
    await publishRegistryImage(registry, 'quorum-worker', image, false, request, registryTransport);
    await verifyPool();
  });
  const drain = await check('stopped Quorum sites and drain', () =>
    withVerifiedDrain(
      {
        source: binding,
        target: binding,
        env,
        getAssertion,
        fetcher,
        credential: drainCredential,
        database: drainDatabase,
        log: () => {},
      },
      ({ check: verifyIdle, verifier: drainVerifier }) =>
        deployAzureFunctions({
          binding,
          directory,
          digests: release.functions,
          credential: request.credential,
          fetcher,
          wait,
          log: () => {},
          preview: true,
          completed: true,
          resume: operations,
          verifier: drainVerifier,
          verifyDrain: async () => {
            await verifyPool();
            return verifyIdle();
          },
        }),
    ),
  );
  await check('stable Quorum journal', verifyVersion);
  return drain;
}

export async function smokeRelease(name, state, directory, check, services) {
  const { env } = services;
  const prefix = name.toUpperCase();
  const input = await check('release settings', () => {
    const binding = JSON.parse(env[prefix + '_RELEASE_BINDING']);
    const revision = env[prefix + '_CANDIDATE_REVISION'];
    const approvedHash = env[prefix + '_APPROVED_SHA256'];
    const anchor = approvedAnchor(env[prefix + '_JOURNAL_ANCHOR']);
    if (!anchor || !/^[a-f0-9]{40}$/.test(revision) || !/^[a-f0-9]{64}$/.test(approvedHash))
      throw new Error('Missing release pins');
    verifyReleaseIdentity(binding, env);
    return { directory, binding, revision, approvedHash, anchor };
  });
  let drain;
  if (name === 'intent') {
    // Pin the only read-only lifecycle stage. No operator-supplied stage
    // reaches the publisher, even if activation or rollback is enabled.
    const result = await check('intent readiness', () =>
      publishIntentRelease({
        ...services,
        ...input,
        stage: 'readiness',
        log: () => {},
      }),
    );
    await check('intent admission and host state', () => {
      const active = state === 'active';
      if (
        !result.ready ||
        result.active !== active ||
        (input.binding.dashboard && result.dashboardRunning !== active) ||
        !isDeepStrictEqual(result.journal_anchor, input.anchor)
      )
        throw new Error('Unexpected active release or sites');
    });
    drain = result.drain;
  } else {
    drain = await stoppedQuorum(input, check, services);
  }
  return {
    state,
    sha256: input.approvedHash,
    revision: input.revision,
    queuesChecked: drain.queuesChecked,
  };
}
