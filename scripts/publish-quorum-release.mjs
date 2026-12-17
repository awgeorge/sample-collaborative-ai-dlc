import { ContainerRegistryContentClient } from '@azure/container-registry';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { isQuorumPoolOrigin } from '../lambda/shared/platform/azure/quorum-configuration.js';
import { federatedCredential, management, releaseGroup } from './azure-release-identity.mjs';
import { deployAzureFunctions, deploymentSites } from './deploy-azure-functions.mjs';
import { withVerifiedDrain } from './quorum-drain.mjs';
import { restoreQuorumPool } from './restore-quorum-pool.mjs';
import { verifyQuorumRelease } from './package-quorum-release.mjs';
import {
  journalTarget,
  planApplicationRelease,
  validatePoolSettings,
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

export function registryTarget(binding) {
  const group = releaseGroup(binding);
  const name = binding.prefix + 'images';
  const id = group + '/providers/Microsoft.ContainerRegistry/registries/' + name;
  const hostname = name + '.azurecr.io';
  if (binding.registry_id?.toLowerCase() !== id.toLowerCase() || binding.login_server !== hostname)
    throw new Error('Unexpected Quorum registry binding');
  return { id, hostname };
}

export function poolTarget(binding, digest) {
  const group = releaseGroup(binding);
  if (
    binding.worker_digest !== digest ||
    !/^sha256:[a-f0-9]{64}$/.test(digest) ||
    !isQuorumPoolOrigin(binding.pool_origin)
  )
    throw new Error('Deployment requires the approved worker digest and private pool');
  const prefix = binding.prefix + 'quorum';
  const name = new URL(binding.pool_origin).hostname.split('.')[0];
  if (!name.startsWith(prefix) || !/^[a-f0-9]{40}$/.test(name.slice(prefix.length)))
    throw new Error('Unexpected Quorum pool name');
  return group + '/providers/Microsoft.App/sessionPools/' + name;
}

async function readResource(id, version, { credential, fetcher, signal }) {
  const { token } = await credential.getToken(management + '/.default', { abortSignal: signal });
  const response = await fetcher(management + id + '?api-version=' + version, {
    method: 'GET',
    redirect: 'error',
    signal,
    headers: { Authorization: 'Bearer ' + token },
  });
  if (!response.ok) throw new Error('Unable to read release resource');
  const resource = await response.json();
  if (
    resource.id?.toLowerCase() !== id.toLowerCase() ||
    resource.properties?.provisioningState !== 'Succeeded'
  )
    throw new Error('Release resource is missing or not ready');
  return resource;
}

// ARM template deployments do not refresh the individual pool properties.
// Verify the live pull-only identity and worker key even on a no-op plan.
function checkWorkerIdentity(binding, pool, identity) {
  const expected = (
    releaseGroup(binding) +
    '/providers/Microsoft.ManagedIdentity/userAssignedIdentities/' +
    binding.prefix +
    '-quorum-pull'
  ).toLowerCase();
  const identities = Object.keys(identity?.userAssignedIdentities ?? {});
  const registry = pool.customContainerTemplate?.registryCredentials;
  const worker = pool.customContainerTemplate?.containers?.[0];
  const key = worker?.env?.[0];
  if (
    identity?.type !== 'UserAssigned' ||
    identities.length !== 1 ||
    identities[0].toLowerCase() !== expected ||
    pool.managedIdentitySettings?.length !== 1 ||
    pool.managedIdentitySettings[0].identity?.toLowerCase() !== expected ||
    pool.managedIdentitySettings[0].lifecycle !== 'None' ||
    registry?.server !== binding.login_server ||
    registry.identity?.toLowerCase() !== expected ||
    registry.username ||
    registry.passwordSecretRef ||
    worker?.command?.length ||
    worker?.args?.length ||
    worker?.env?.length !== 1 ||
    key?.name !== 'QUORUM_SESSION_PUBLIC_KEY' ||
    typeof key.value !== 'string' ||
    key.secretRef ||
    createHash('sha256').update(key.value).digest('hex') !== binding.pool_settings.public_key_sha256
  )
    throw new Error('Live session pool identity or worker configuration changed');
}

async function checkPool(binding, id, image, request) {
  const { properties: pool, identity } = await readResource(id, '2026-01-01', request);
  const containers = pool.customContainerTemplate?.containers;
  const settings = binding.pool_settings;
  if (settings) checkWorkerIdentity(binding, pool, identity);
  if (
    settings &&
    (pool.poolManagementType !== 'Dynamic' ||
      pool.scaleConfiguration?.maxConcurrentSessions !== settings.max_sessions ||
      pool.scaleConfiguration?.readySessionInstances !== 0 ||
      pool.sessionNetworkConfiguration?.status !==
        (settings.copilot_egress === 'disabled' ? 'EgressDisabled' : 'EgressEnabled'))
  )
    throw new Error('Live session pool capacity or egress does not match the release');
  const environment =
    releaseGroup(binding) +
    '/providers/Microsoft.App/managedEnvironments/' +
    binding.prefix +
    '-quorum';
  if (
    pool.environmentId?.toLowerCase() !== environment.toLowerCase() ||
    pool.containerType !== 'CustomContainer' ||
    pool.poolManagementEndpoint?.replace(/\/$/, '') !== binding.pool_origin ||
    containers?.length !== 1 ||
    containers[0].name !== 'quorum' ||
    containers[0].image !== image
  )
    throw new Error('Live session pool does not match the approved release');
}

async function ensureImage(client, { manifest, blobs }, publish, abortSignal) {
  const options = { abortSignal };
  let remote;
  try {
    remote = await client.getManifest(manifest.digest, options);
  } catch (error) {
    // A failed read is not permission to overwrite a worker. Only a missing
    // digest during the dedicated publisher stage permits a new upload.
    if (!publish || error.statusCode !== 404) throw error;
  }
  if (!remote && publish) {
    for (const { bytes, digest } of blobs) {
      const result = await client.uploadBlob(bytes, options);
      if (result.digest !== digest || result.sizeInBytes !== bytes.length)
        throw new Error('Registry returned an unexpected worker blob');
    }
    // Buffer input with no tag preserves the exact reviewed OCI bytes.
    const result = await client.setManifest(manifest.bytes, options);
    if (result.digest !== manifest.digest)
      throw new Error('Registry returned an unexpected worker digest');
    remote = await client.getManifest(manifest.digest, options);
  }
  if (remote.digest !== manifest.digest || !manifest.bytes.equals(remote.content))
    throw new Error('Registry manifest verification failed');
}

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
  if (!publicationStages.includes(stage)) throw new Error('Unknown Quorum release stage');
  const publish = stage === 'worker';
  const preview = stage === 'readiness';
  const restore = stage === 'restore' || preview;
  const { id, hostname } = registryTarget(binding);
  const { release, image } = await verifyQuorumRelease(directory, revision, approvedHash);
  const reference = hostname + '/' + repository + '@' + release.worker_digest;
  if (publish) {
    if (binding.sites !== undefined) throw new Error('Expected a dedicated image publisher');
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
    journalTarget(binding);
    if (binding.pool_settings !== undefined) validatePoolSettings(binding.pool_settings);
    if (!/^(initial|[a-f0-9]{64})$/.test(env.QUORUM_RELEASE_FROM))
      throw new Error('Expected an approved release source');
  }
  const request = {
    credential: credential ?? federatedCredential(binding, env, getAssertion),
    fetcher,
    signal: AbortSignal.timeout(15 * 60 * 1000),
  };
  const { properties: registry } = await readResource(id, '2025-11-01', request);
  if (
    registry.loginServer !== hostname ||
    registry.adminUserEnabled !== false ||
    registry.anonymousPullEnabled !== false ||
    registry.publicNetworkAccess !== 'Disabled'
  )
    throw new Error('Expected the private, passwordless Quorum registry');
  const client = new ContainerRegistryContentClient(
    'https://' + hostname,
    repository,
    request.credential,
    {
      httpClient: registryTransport,
      redirectOptions: { allowCrossOriginRedirects: false },
    },
  );
  await ensureImage(client, image, publish, request.signal);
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
          hostname + '/' + repository + '@' + source.worker_digest,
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
