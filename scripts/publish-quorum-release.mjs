import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { drainTarget, federatedCredential } from './azure-release-identity.mjs';
import {
  registryTarget,
  poolTarget,
  checkPool,
  publishRegistryImage,
} from './azure-release-registry.mjs';
export { registryTarget, poolTarget };
import { deployAzureFunctions, deploymentSites } from './deploy-azure-functions.mjs';
import { withVerifiedDrain } from './quorum-drain.mjs';
import { restoreInputs, restoreQuorumPool } from './restore-quorum-pool.mjs';
import { verifyQuorumRelease } from './package-quorum-release.mjs';
import {
  journalTarget,
  planApplicationRelease,
  validatePoolSettings,
  approvedAnchor,
  reconciliationApproval,
} from './quorum-release-journal.mjs';

export const publicationStages = [
  'worker',
  'applications',
  'recover',
  'rollback',
  'history',
  'reconcile',
  'restore',
  'readiness',
];
const zipStage = (stage) => ['recover', 'rollback', 'history', 'reconcile'].includes(stage);
export const historicalStage = (stage) =>
  zipStage(stage) || stage === 'restore' || stage === 'readiness';
const repository = 'quorum-worker';

async function deployDrainedApplications(
  {
    deployment,
    plan,
    preview,
    binding,
    env,
    getAssertion,
    terraformExecutor,
    verifyPool,
    verifySource,
  },
  { check, verifier },
) {
  const destination = deployment.binding;
  async function verifyDrain() {
    await verifySource();
    await verifyPool();
    return check();
  }
  async function restorePool(preflight, verifyRoutes) {
    const origins = plan.restoration.retry
      ? [binding.pool_origin, destination.pool_origin]
      : [binding.pool_origin];
    // A retry can start with a partial switch. Pin each site's observed
    // origin until the inspected plan explicitly changes that site.
    const routes = await verifyRoutes({ allowed: origins });
    await preflight(routes);
    const switchRequired = await restoreQuorumPool({
      env,
      source: binding,
      target: destination,
      retry: plan.restoration.retry,
      routes,
      getAssertion,
      execute: terraformExecutor,
      preview,
      verifier,
      beforeApply: async () => {
        if (plan.resume?.length) throw new Error('Pool changed after rollback uploads began');
        await preflight(routes);
        await plan.checkpoint([]);
        // A reservation is durable and resumable. Recheck after the blob
        // write before allowing a saved plan to change either route.
        await preflight(routes);
        await plan.verifyVersion();
      },
    });
    if (preview) {
      if (switchRequired && plan.resume?.length)
        throw new Error('Pool changed after rollback uploads began');
      const drain = await preflight(routes);
      await plan.verifyVersion();
      return {
        ready: true,
        from: env.QUORUM_RELEASE_FROM,
        pool_origin: destination.pool_origin,
        switchRequired,
        drain,
      };
    }
  }
  const result = await deployAzureFunctions({
    ...deployment,
    verifyDrain,
    verifier,
    preview,
    restorePool: plan.restoration ? restorePool : undefined,
  });
  if (preview) return result;
  return plan.complete(result);
}

export async function preflightQuorumRelease({
  stage,
  directory,
  binding,
  revision,
  approvedHash,
  env = process.env,
}) {
  if (!publicationStages.includes(stage)) throw new Error('Unknown Quorum release stage');
  const publish = stage === 'worker';
  const preview = stage === 'readiness';
  const restore = stage === 'restore' || preview;
  const registry = registryTarget(binding);
  const { hostname } = registry;
  const { release, image } = await verifyQuorumRelease(directory, revision, approvedHash);
  const reference = hostname + '/' + repository + '@' + release.worker_digest;
  if (publish) {
    if (binding.sites !== undefined || binding.kind !== undefined)
      throw new Error('Expected a dedicated image publisher');
  } else {
    deploymentSites(binding);
    poolTarget(binding, restore ? binding.worker_digest : release.worker_digest);
    if (
      restore &&
      ((!preview && env.QUORUM_POOL_RESTORE_ENABLED !== 'true') ||
        !/^[a-f0-9]{64}$/.test(env.QUORUM_RELEASE_FROM) ||
        !env.QUORUM_DRAIN_BINDING ||
        !binding.pool_settings)
    )
      throw new Error('Expected protected source and drain verifier settings');
    if (zipStage(stage) && !env.QUORUM_DRAIN_BINDING)
      throw new Error('Expected a protected ZIP drain verifier');
    approvedAnchor(env.QUORUM_JOURNAL_ANCHOR);
    if (stage === 'reconcile') reconciliationApproval(env.QUORUM_JOURNAL_RECONCILIATION);
    if (historicalStage(stage)) {
      const verifier = drainTarget(binding, JSON.parse(env.QUORUM_DRAIN_BINDING));
      if (restore) restoreInputs(env, binding, release.worker_digest, verifier);
    }
    journalTarget(binding);
    if (binding.pool_settings !== undefined) validatePoolSettings(binding.pool_settings);
    const from = env.QUORUM_RELEASE_FROM;
    if (from === 'initial' && zipStage(stage) && stage !== 'recover')
      throw new Error('Rollback requires the approved source and last verified release');
    if (!/^(initial|[a-f0-9]{64})$/.test(from) || from === approvedHash)
      throw new Error('Expected an approved release source');
  }
  return { publish, preview, restore, registry, release, image, reference };
}

export async function publishQuorumRelease({
  stage,
  directory,
  binding,
  revision,
  approvedHash,
  env = process.env,
  credential,
  getAssertion,
  fetcher = fetch,
  registryTransport,
  journalTransport,
  terraformExecutor,
  drainCredential,
  drainDatabase,
  wait,
  log = console.log,
}) {
  const { publish, preview, restore, registry, release, image, reference } =
    await preflightQuorumRelease({ stage, directory, binding, revision, approvedHash, env });
  const request = {
    credential: credential ?? federatedCredential(binding, env, getAssertion),
    fetcher,
    signal: AbortSignal.timeout(15 * 60 * 1000),
  };
  await publishRegistryImage(registry, repository, image, publish, request, registryTransport);
  let receipt;
  if (!publish) {
    const plan = await planApplicationRelease({
      binding,
      credential: request.credential,
      journalTransport,
      stage: preview ? 'restore' : stage,
      reconciliation: env.QUORUM_JOURNAL_RECONCILIATION,
      anchor: env.QUORUM_JOURNAL_ANCHOR,
      from: env.QUORUM_RELEASE_FROM,
      target: {
        sha256: approvedHash,
        revision,
        worker_digest: release.worker_digest,
        pool_origin: binding.pool_origin,
        ...(binding.pool_settings && { pool_settings: binding.pool_settings }),
      },
    });
    const destination = plan.restoration?.binding ?? binding;
    const pool = poolTarget(destination, release.worker_digest);
    const verifyPool = () =>
      checkPool(destination, pool, reference, {
        ...request,
        signal: AbortSignal.timeout(30000),
      });
    await verifyPool();
    const deployment = {
      reconcile: stage === 'history' || stage === 'reconcile',
      replacedAttempts: plan.replacedAttempts,
      completed: plan.completed,
      resume: plan.resume,
      supersede: plan.supersede,
      checkpoint: plan.checkpoint,
      verifyInventory: plan.verifyInventory,
      binding: destination,
      directory,
      digests: release.functions,
      credential: request.credential,
      fetcher,
      wait,
      log,
    };
    if (stage === 'applications') {
      const operations = await deployAzureFunctions(deployment);
      await verifyPool();
      receipt = await plan.complete(operations);
    } else {
      // ZIP-only operations supply a destination binding. Only the journal
      // can identify the source worker in that same Azure environment.
      const source = restore
        ? binding
        : {
            ...binding,
            worker_digest: plan.drainSource.worker_digest,
            pool_origin: plan.drainSource.pool_origin,
            pool_settings: plan.drainSource.pool_settings,
          };
      // Authenticate both origins with ARM before sending session credentials.
      const verifySource = () =>
        checkPool(
          source,
          poolTarget(source, source.worker_digest),
          registry.hostname + '/' + repository + '@' + source.worker_digest,
          { ...request, signal: AbortSignal.timeout(30000) },
        );
      await verifySource();
      receipt = await withVerifiedDrain(
        {
          source,
          target: destination,
          env,
          getAssertion,
          fetcher,
          log,
          credential: drainCredential,
          database: drainDatabase,
        },
        (drain) =>
          deployDrainedApplications(
            {
              deployment,
              plan,
              preview,
              binding,
              env,
              getAssertion,
              terraformExecutor,
              verifyPool,
              verifySource,
            },
            drain,
          ),
      );
    }
  }
  return {
    ...receipt,
    stage,
    revision,
    sha256: approvedHash,
    image: reference,
    worker_digest: release.worker_digest,
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [stage, directory, ...extra] = process.argv.slice(2);
  if (!publicationStages.includes(stage) || !directory || extra.length)
    throw new Error(
      'Usage: publish-quorum-release.mjs <' +
        publicationStages.join('|') +
        '> <candidate-directory>',
    );
  try {
    const revision = historicalStage(stage)
      ? process.env.QUORUM_CANDIDATE_REVISION
      : execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const receipt = await publishQuorumRelease({
      stage,
      directory,
      revision,
      binding: JSON.parse(process.env.QUORUM_RELEASE_BINDING),
      approvedHash: process.env.QUORUM_APPROVED_SHA256,
    });
    console.log(JSON.stringify(receipt));
  } catch {
    console.error(
      'Quorum release halted. Reconcile the registry digest and any submitted operations before retrying.',
    );
    process.exitCode = 1;
  }
}
