import { createHash } from 'node:crypto';
import { intentTaskHub } from '../lambda/azure-api/config.js';
import { intentHostConfiguration } from '../lambda/shared/platform/azure/intent-configuration.js';
import { canonicalJson } from '../lambda/shared/workflow-checkpoint.js';
import { federatedCredential, releaseGroup, uuid } from './azure-release-identity.mjs';
import {
  registryTarget,
  poolTarget,
  checkPool,
  publishRegistryImage,
} from './azure-release-registry.mjs';
import { deployAzureFunctions, deploymentSites } from './deploy-azure-functions.mjs';
import { intentFunctionTargets } from './package-azure-functions.mjs';
import { verifyIntentRelease } from './package-intent-release.mjs';
import {
  intentJournalTarget,
  planIntentRelease,
  validatePoolSettings,
} from './quorum-release-journal.mjs';

// Match Terraform jsonencode, including the legacy HTML and line escapes.
export function intentRouteHash(settings) {
  const json = canonicalJson(settings).replace(
    /[<>&\u2028\u2029]/g,
    (char) => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'),
  );
  return createHash('sha256').update(json).digest('hex');
}

const roleName = (target) => target.slice('azure-intent-'.length);

const sharedSettings = [
  'AZURE_WORKFLOW_VERSION',
  'AZURE_RUNTIME_PROFILE',
  'INTENT_SESSION_SIGNING_KEY_ID',
  'INTENT_BROKER_ORIGIN',
  'INTENT_GATEWAY_ORIGIN',
  'AZURE_CONTROL_CLIENT_ID',
  'AZURE_BROKER_CLIENT_ID',
  ...intentFunctionTargets.map(
    (name) => 'AZURE_INTENT_' + roleName(name).toUpperCase() + '_CLIENT_ID',
  ),
];

// Validate the protected Terraform output independently of the live ARM response.
function verifyHostBinding(binding, target) {
  const role = roleName(target);
  const { prefix } = binding;
  const hostname = binding.hostnames[role];
  const settings = binding.settings[target];
  const controller = binding.settings['azure-intent-controller'];
  // Older, externally provisioned sites supply their own host storage.
  // The managed profile pins every host account in the signed-off settings.
  const managed = controller.AzureWebJobsStorage__accountName !== undefined;
  const account = prefix + 'i' + (role === 'controller' ? 'ctrl' : role);
  if (settings.AzureWebJobsStorage__accountName !== (managed ? account : undefined))
    throw new Error('Unexpected intent host storage for ' + target);
  const flag = 'AZURE_INTENT_' + role.toUpperCase() + '_ENABLED';
  const hostPattern = new RegExp(
    '^' + prefix + '-intent-' + role + '(-[a-z0-9]+)?([.][a-z0-9-]+)?[.]azurewebsites[.]net$',
  );
  const keyPattern = new RegExp(
    '^https://' + prefix + '-broker[.]vault[.]azure[.]net/keys/intent-sessions/[a-f0-9]{32}$',
  );
  const database =
    'postgres://' +
    prefix +
    '-intent-' +
    role +
    '@' +
    prefix +
    '-postgres.postgres.database.azure.com/aidlc';
  if (
    !hostPattern.test(hostname) ||
    !keyPattern.test(settings.INTENT_SESSION_SIGNING_KEY_ID) ||
    settings[flag] !== 'false' ||
    settings.PLATFORM_PROVIDER !== 'azure' ||
    settings.AZURE_POSTGRES_URL !== database ||
    settings.AzureWebJobsStorage__credential !== 'managedidentity' ||
    sharedSettings.some((key) => !settings[key]?.trim() || settings[key] !== controller[key])
  )
    throw new Error('Inconsistent intent host binding for ' + target);

  if (role === 'broker') {
    if (
      settings.AZURE_KEY_VAULT_URL !== 'https://' + prefix + '-broker.vault.azure.net/' ||
      settings.AZURE_COPILOT_TOKEN_VAULT_URL !== 'https://' + prefix + '-tokens.vault.azure.net/'
    )
      throw new Error('Unexpected intent broker vaults');
  } else if (
    settings.AZURE_BLOB_ENDPOINT !== 'https://' + prefix + 'objects.blob.core.windows.net/' ||
    settings.AZURE_COPILOT_TOKEN_VAULT_URL !== undefined
  )
    throw new Error('Unexpected intent artifact or credential route');

  if (role === 'controller') {
    const hub = intentTaskHub(settings);
    if (
      [prefix + 'qjobs', prefix + 'objects'].includes(hub.account) ||
      (managed &&
        (hub.account !== prefix + 'ijobs' ||
          !settings.AzureFunctionsJobHost__extensions__durableTask__storageProvider__partitionCount)) ||
      settings.INTENT_SESSION_POOL_ORIGIN !== binding.pool_origin
    )
      throw new Error('Unexpected intent dispatch route');
  } else if (
    settings.COPILOT_OAUTH_CLIENT_ID !==
    binding.settings['azure-intent-broker'].COPILOT_OAUTH_CLIENT_ID
  )
    throw new Error('Mismatched intent OAuth clients');

  // Run the enabled startup checks on an in-memory copy. Sites stay stopped.
  const config = intentHostConfiguration(
    { ...settings, [flag]: 'true', WEBSITE_DEFAULT_HOSTNAME: hostname },
    role.toUpperCase(),
  );
  if (
    config.clientId !== settings.AzureWebJobsStorage__clientId ||
    [binding.client_id, binding.publisher_id].some(
      (id) => id.toLowerCase() === config.clientId.toLowerCase(),
    )
  )
    throw new Error('Unexpected intent host identity');
}

// Verify live wiring before every upload. Host storage connection aliases
// can override accountName even when the expected settings compare equal.
function verifyManagedSite(binding, role, app, expected, settings) {
  const root = releaseGroup(binding) + '/providers/';
  const subnet =
    root +
    'Microsoft.Network/virtualNetworks/' +
    binding.prefix +
    '-network/subnets/intent-' +
    role;
  const plan = root + 'Microsoft.Web/serverfarms/' + binding.prefix + '-intent-' + role;
  const storage = app.functionAppConfig.deployment.storage;
  const endpoint =
    'https://' +
    expected.AzureWebJobsStorage__accountName +
    '.blob.core.windows.net/' +
    role +
    '-package';
  if (
    app.virtualNetworkSubnetId?.toLowerCase() !== subnet.toLowerCase() ||
    app.serverFarmId?.toLowerCase() !== plan.toLowerCase() ||
    storage.type !== 'blobContainer' ||
    storage.value !== endpoint ||
    Object.keys(settings).some(
      (key) =>
        /^(AzureWebJobsStorage__|QuorumStorage|QUORUM_)/i.test(key) &&
        !Object.hasOwn(expected, key),
    )
  )
    throw new Error('Unexpected managed intent site wiring for ' + role);
}

function verifyLiveHost(binding, target, site, settings) {
  const expected = binding.settings[target];
  const forbidden =
    /^(?:AzureWebJobsStorage|WEBSITE_RUN_FROM_PACKAGE|DATABASE_URL|AZURE_CLIENT_SECRET|AZURE_QUORUM_ENABLED)$/i;
  const owned =
    /^(?:AZURE_INTENT_|INTENT_|IntentStorage|AzureFunctionsJobHost__extensions__durableTask__|AZURE_COPILOT_|COPILOT_|AZURE_KEY_VAULT_|AZURE_BLOB_|AZURE_POSTGRES_)/i;
  const [identity] = Object.values(site.identity.userAssignedIdentities);
  if (
    !settings ||
    site.properties.defaultHostName !== binding.hostnames[roleName(target)] ||
    (identity.clientId !== undefined &&
      identity.clientId.toLowerCase() !== expected.AzureWebJobsStorage__clientId.toLowerCase()) ||
    Object.entries(expected).some(
      ([key, value]) => typeof value !== 'string' || settings[key] !== value,
    ) ||
    Object.keys(settings).some(
      (key) => forbidden.test(key) || (owned.test(key) && !Object.hasOwn(expected, key)),
    )
  )
    throw new Error('Unexpected private intent settings for ' + target);
  if (expected.AzureWebJobsStorage__accountName)
    verifyManagedSite(binding, roleName(target), site.properties, expected, settings);
}

export function verifyIntentBinding(binding, release) {
  const sites = deploymentSites(binding, intentFunctionTargets);
  intentJournalTarget(binding);
  validatePoolSettings(binding.pool_settings);
  if (
    binding.kind !== 'intent-applications' ||
    !uuid.test(binding.publisher_id) ||
    binding.client_id.toLowerCase() === binding.publisher_id.toLowerCase() ||
    Object.keys(binding.settings).length !== sites.length ||
    intentRouteHash(binding.settings) !== binding.pool_settings.route_sha256 ||
    binding.settings['azure-intent-controller'].INTENT_RUNTIME_VERSION !== release.runtime_version
  )
    throw new Error('Expected the approved intent deployment binding and runtime');
  for (const { target } of sites) verifyHostBinding(binding, target);
  return poolTarget(binding, release.worker_digest, 'intent');
}

export async function publishIntentRelease({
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
  wait,
  log,
}) {
  const publish = stage === 'worker';
  if (!publish && stage !== 'applications') throw new Error('Unknown intent release stage');
  const registry = registryTarget(binding);
  const { release, image } = await verifyIntentRelease(directory, revision, approvedHash);
  const { worker_digest, runtime_version } = release;
  const reference = registry.hostname + '/intent-worker@' + worker_digest;
  const from = env.INTENT_RELEASE_FROM;
  let pool;
  if (publish) {
    if (
      binding.kind !== 'intent-worker' ||
      binding.sites !== undefined ||
      binding.settings !== undefined
    )
      throw new Error('Expected a dedicated intent worker publisher');
  } else {
    pool = verifyIntentBinding(binding, release);
    if (!/^(initial|[a-f0-9]{64})$/.test(from))
      throw new Error('Expected the approved intent source');
  }
  const request = {
    credential: credential ?? federatedCredential(binding, env, getAssertion),
    fetcher,
    signal: AbortSignal.timeout(15 * 60 * 1000),
  };
  await publishRegistryImage(registry, 'intent-worker', image, publish, request, registryTransport);
  const receipt = {
    stage,
    revision,
    sha256: approvedHash,
    image: reference,
    worker_digest,
    runtime_version,
  };
  if (publish) return receipt;
  const plan = await planIntentRelease({
    binding,
    credential: request.credential,
    journalTransport,
    anchor: env.INTENT_JOURNAL_ANCHOR,
    from,
    target: {
      sha256: approvedHash,
      revision,
      worker_digest,
      pool_origin: binding.pool_origin,
      pool_settings: binding.pool_settings,
    },
  });
  const verifyPool = () =>
    checkPool(
      binding,
      pool,
      reference,
      { ...request, signal: AbortSignal.timeout(30000) },
      'intent',
    );
  await verifyPool();
  const operations = await deployAzureFunctions({
    binding,
    directory,
    digests: release.functions,
    credential: request.credential,
    fetcher,
    wait,
    log,
    completed: plan.completed,
    resume: plan.resume,
    checkpoint: plan.checkpoint,
    async verifyInventory() {
      await plan.verifyInventory?.();
      await verifyPool();
    },
    verifyIntentSite(target, site, settings) {
      verifyLiveHost(binding, target, site, settings);
    },
  });
  const { journal_anchor } = await plan.complete(operations);
  return { ...receipt, operations, journal_anchor };
}
