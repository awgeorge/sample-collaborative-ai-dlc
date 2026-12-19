import { ContainerRegistryContentClient } from '@azure/container-registry';
import { createHash } from 'node:crypto';
import { isSessionPoolOrigin } from '../lambda/shared/platform/azure/quorum-configuration.js';
import { management, releaseGroup } from './azure-release-identity.mjs';
export function registryTarget(binding) {
  const group = releaseGroup(binding);
  const name = binding.prefix + 'images';
  const id = group + '/providers/Microsoft.ContainerRegistry/registries/' + name;
  const hostname = name + '.azurecr.io';
  if (binding.registry_id?.toLowerCase() !== id.toLowerCase() || binding.login_server !== hostname)
    throw new Error('Unexpected Quorum registry binding');
  return { id, hostname };
}

export function poolTarget(binding, digest, role = 'quorum') {
  const group = releaseGroup(binding);
  if (
    binding.worker_digest !== digest ||
    !/^sha256:[a-f0-9]{64}$/.test(digest) ||
    !isSessionPoolOrigin(binding.pool_origin)
  )
    throw new Error('Deployment requires the approved worker digest and private pool');
  const prefix = binding.prefix + role;
  const name = new URL(binding.pool_origin).hostname.split('.')[0];
  if (!name.startsWith(prefix) || !/^[a-f0-9]{40}$/.test(name.slice(prefix.length)))
    throw new Error('Unexpected ' + (role === 'quorum' ? 'Quorum' : 'intent') + ' pool name');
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
function checkWorkerIdentity(binding, pool, identity, role, isolation) {
  const expected = (
    releaseGroup(binding) +
    '/providers/Microsoft.ManagedIdentity/userAssignedIdentities/' +
    binding.prefix +
    '-' +
    role +
    '-pull'
  ).toLowerCase();
  const identities = Object.keys(identity?.userAssignedIdentities ?? {});
  const registry = pool.customContainerTemplate?.registryCredentials;
  const worker = pool.customContainerTemplate?.containers?.[0];
  const key = worker?.env?.find(
    (entry) => entry.name === role.toUpperCase() + '_SESSION_PUBLIC_KEY',
  );
  // Legacy pools can still be drained or restored. Qualification requires
  // the exact network profile, and no release may accept a different one.
  const network = worker?.env?.find((entry) => entry.name === 'WORKER_NETWORK_PROFILE');
  const routes = role === 'intent' ? ['INTENT_GATEWAY_ORIGIN', 'INTENT_BROKER_ORIGIN'] : [];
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
    worker?.volumeMounts?.length ||
    pool.customContainerTemplate.volumes?.length ||
    pool.customContainerTemplate.initContainers?.length ||
    pool.customContainerTemplate.secrets?.length ||
    (isolation && !network) ||
    (network &&
      (network.secretRef ||
        binding.pool_settings.copilot_egress === 'disabled' ||
        network.value !== workerNetworkProfile(binding))) ||
    worker?.env?.length !== 1 + routes.length + Number(Boolean(network)) ||
    routes.some(
      (name) =>
        !worker.env.some(
          (entry) =>
            entry.name === name &&
            !entry.secretRef &&
            entry.value === binding.settings['azure-intent-controller'][name],
        ),
    ) ||
    typeof key?.value !== 'string' ||
    key.secretRef ||
    createHash('sha256').update(key.value).digest('hex') !== binding.pool_settings.public_key_sha256
  )
    throw new Error('Live session pool identity or worker configuration changed');
}

export function workerNetworkProfile(binding) {
  const plan = binding.pool_settings?.copilot_egress;
  if (!['standard', 'business', 'enterprise', 'individual'].includes(plan))
    throw new Error('A restricted Copilot profile is required');
  return binding.prefix + ':' + plan;
}

export async function checkPool(binding, id, image, request, role = 'quorum') {
  const { properties: pool, identity } = await readResource(id, '2026-01-01', request);
  const containers = pool.customContainerTemplate?.containers;
  const settings = binding.pool_settings;
  if (settings || request.isolation)
    checkWorkerIdentity(binding, pool, identity, role, request.isolation);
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
    '-' +
    role;
  if (
    pool.environmentId?.toLowerCase() !== environment.toLowerCase() ||
    pool.containerType !== 'CustomContainer' ||
    pool.poolManagementEndpoint?.replace(/\/$/, '') !== binding.pool_origin ||
    containers?.length !== 1 ||
    containers[0].name !== role ||
    ((role === 'intent' || request.isolation) &&
      (pool.customContainerTemplate.ingress?.targetPort !== 8080 ||
        pool.dynamicPoolConfiguration?.lifecycleConfiguration?.lifecycleType !== 'Timed' ||
        pool.dynamicPoolConfiguration.lifecycleConfiguration.cooldownPeriodInSeconds !== 600)) ||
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

export async function publishRegistryImage(
  { id, hostname },
  repository,
  image,
  publish,
  request,
  registryTransport,
) {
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
}
