import { quorumDashboardDigest } from './azure-deployment-evidence.mjs';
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
import { activationPins, quorumSiteControls } from './quorum-site-controls.mjs';
import { withVerifiedDrain } from './quorum-drain.mjs';
import {
  approvedAnchor,
  currentQuorumRelease,
  journalTarget,
  validatePoolSettings,
} from './quorum-release-journal.mjs';

export const quorumTransitions = ['activate', 'deactivate'];

export async function preflightQuorumDeployment({
  stage,
  binding,
  revision,
  approvedHash,
  directory,
  env,
}) {
  verifyReleaseIdentity(binding, env);
  const transition = quorumTransitions.includes(stage);
  if (
    (!transition && !['smoke-active', 'smoke-stopped', 'smoke-isolation'].includes(stage)) ||
    !/^[a-f0-9]{40}$/.test(revision) ||
    !/^[a-f0-9]{64}$/.test(approvedHash) ||
    (transition && env.QUORUM_RELEASE_FROM !== approvedHash) ||
    (stage === 'activate' && env.QUORUM_ACTIVATION_ENABLED !== 'true')
  )
    throw new Error('Missing Quorum activation approval');
  if (!approvedAnchor(env.QUORUM_JOURNAL_ANCHOR)) throw new Error('Missing current journal anchor');
  const registry = registryTarget(binding);
  deploymentSites(binding);
  journalTarget(binding);
  validatePoolSettings(binding.pool_settings);
  const verifier = drainTarget(binding, JSON.parse(env.QUORUM_DRAIN_BINDING));
  const pins =
    stage !== 'smoke-stopped' || env.QUORUM_ACTIVATION_BINDING
      ? activationPins(binding, verifier, JSON.parse(env.QUORUM_ACTIVATION_BINDING))
      : undefined;
  // An active deployment can outlive its preparation artifact. Shutdown
  // checks the exact journal head, live pool and all operation IDs below.
  if (stage === 'deactivate') {
    const release = { worker_digest: binding.worker_digest };
    return { registry, pool: poolTarget(binding, release.worker_digest), release, pins };
  }
  const { release, image } = await verifyQuorumRelease(directory, revision, approvedHash);
  const pool = poolTarget(binding, release.worker_digest);
  if (
    stage !== 'smoke-stopped' &&
    (release.quorum_admission !== 1 || binding.pool_settings.copilot_egress === 'disabled')
  )
    throw new Error('Expected an admission-aware Quorum release with restricted egress');
  return { registry, pool, release, image, pins };
}

// Only the current anchored deployment can change admission. Smoke never
// receives a writer and cannot select an activation or publication stage.
export function smokeQuorumDeployment({ state, ...input }, check, services) {
  return currentDeployment({ ...input, stage: 'smoke-' + state }, check, services);
}

export async function manageQuorumDeployment(options) {
  const { stage, binding, approvedHash, revision, directory } = options;
  if (!quorumTransitions.includes(stage)) throw new Error('Expected a Quorum transition');
  const drain = await currentDeployment(
    { stage, binding, approvedHash, revision, directory },
    (_, work) => work(),
    options,
  );
  return {
    stage,
    sha256: approvedHash,
    revision,
    active: stage === 'activate',
    queuesChecked: drain.queuesChecked,
    cloudQualified: false,
  };
}

async function currentDeployment(
  { stage, binding, approvedHash, revision, directory },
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
  const { registry, pool, release, image, pins } = await check('Quorum candidate and routes', () =>
    preflightQuorumDeployment({ stage, binding, revision, approvedHash, directory, env }),
  );
  const request = {
    isolation: stage === 'smoke-isolation',
    credential: credential ?? federatedCredential(binding, env, getAssertion),
    fetcher,
    signal: AbortSignal.timeout(15 * 60 * 1000),
  };
  const { operations, verifyVersion } = await check('current Quorum journal', () =>
    currentQuorumRelease({
      binding,
      anchor: approvedAnchor(env.QUORUM_JOURNAL_ANCHOR),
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
    if (stage !== 'deactivate')
      await publishRegistryImage(
        registry,
        'quorum-worker',
        image,
        false,
        request,
        registryTransport,
      );
    await verifyPool();
  });
  const transition = quorumTransitions.includes(stage);
  const expectedActive = stage === 'activate' || stage === 'smoke-active';
  const evidence = await check(
    expectedActive ? 'active Quorum sites and drain' : 'stopped Quorum sites and drain',
    () =>
      withVerifiedDrain(
        {
          source: binding,
          target: binding,
          env,
          getAssertion,
          fetcher,
          credential: drainCredential,
          database: drainDatabase,
          manageAdmission: transition,
          isolation: stage === 'smoke-isolation',
          log: () => {},
        },
        async (drain) => {
          if (pins) {
            const controls = quorumSiteControls({
              binding,
              verifier: drain.verifier,
              pins,
              approvedHash,
              request,
              wait,
            });
            return verifyManagedSites({
              stage,
              expectedActive,
              approvedHash,
              operations,
              controls,
              drain,
              verifyPool,
              verifyVersion,
            });
          }
          // Older stopped deployments have no admission table or site pins.
          return deployAzureFunctions({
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
            verifier: drain.verifier,
            verifyDrain: async () => {
              await verifyPool();
              return drain.check();
            },
          });
        },
      ),
  );
  await check('stable Quorum journal', verifyVersion);
  if (stage === 'smoke-active')
    return {
      ...evidence,
      dashboardRouteSha256: quorumDashboardDigest(
        pins.sites['azure-api'].hostname,
        pins.sites['azure-broker'].hostname,
      ),
    };
  return evidence;
}

async function verifyManagedSites({
  stage,
  expectedActive,
  approvedHash,
  operations,
  controls,
  drain,
  verifyPool,
  verifyVersion,
}) {
  const transition = quorumTransitions.includes(stage);
  let active = await drain.inspect();
  const expected = expectedActive ? approvedHash : null;
  if ((active !== null && active !== approvedHash) || (!transition && active !== expected))
    throw new Error('Unexpected active Quorum release');
  await verifyVersion();
  await controls.verifyOperations(operations);
  // A broken listener must not prevent closing admission. Still require
  // the approved private sites, settings and release before changing them.
  await controls.inventory(
    stage === 'deactivate' || (transition && active === null) ? undefined : active !== null,
  );

  // A blocked shutdown keeps existing work running on its pinned route,
  // while refusing new edits even if the runner exits before stopping sites.
  if (stage === 'deactivate' && active !== null) {
    await verifyVersion();
    await drain.setActive(active, null);
    active = null;
  }
  async function guard() {
    await verifyPool();
    const evidence = await drain.check();
    await verifyVersion();
    if ((await drain.inspect()) !== active) throw new Error('Quorum admission changed');
    return evidence;
  }
  await guard();
  if (transition && active === null) await controls.transition(expectedActive, guard);
  if (expectedActive) await controls.probeHosts();
  let evidence, isolation;
  try {
    if (stage === 'smoke-isolation') isolation = await drain.qualify();
  } finally {
    evidence = await guard();
  }
  await controls.verifyOperations(operations);
  await controls.inventory(expectedActive);
  await verifyVersion();
  if (stage === 'activate' && active === null) await drain.setActive(null, approvedHash);
  if ((await drain.inspect()) !== expected) throw new Error('Quorum admission was not confirmed');
  return isolation ? { ...evidence, isolation } : evidence;
}
