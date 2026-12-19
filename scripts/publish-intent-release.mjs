import { isDeepStrictEqual } from 'node:util';
import { intentSiteControls, manageIntentSites } from './intent-lifecycle.mjs';
import { verifyIntentDrainTarget, withVerifiedIntentDrain } from './quorum-drain.mjs';
import { createHash } from 'node:crypto';
import { isPinnedCopilotModel } from '../lambda/shared/platform/quorum-model.js';
import { intentTaskHub } from '../lambda/azure-api/config.js';
import { intentGitHubConfiguration } from '../lambda/shared/platform/azure/intent-github.js';
import { intentHostConfiguration } from '../lambda/shared/platform/azure/intent-configuration.js';
import { intentRuntimeVersion } from '../lambda/shared/platform/azure/intent-routes.js';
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
import { verifiedCatalog } from '../lambda/agentcore/checks/intent-npm-catalog.js';
import { verifyIntentRelease } from './package-intent-release.mjs';
import {
  intentJournalTarget,
  planIntentRelease,
  validatePoolSettings,
  approvedAnchor,
} from './quorum-release-journal.mjs';

// Match Terraform jsonencode, including the legacy HTML and line escapes.
export function intentRouteHash(settings, dashboard) {
  // Preserve existing receipts. The digest is checked against the release
  // manifest on each activation, not incorporated in the stable route.
  const json = canonicalJson(dashboard === undefined ? settings : { settings, dashboard }).replace(
    /[<>&\u2028\u2029]/g,
    (char) => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'),
  );
  return createHash('sha256').update(json).digest('hex');
}

const roleName = (target) => target.slice('azure-intent-'.length);

const forbiddenHostSetting =
  /^(?:AzureWebJobsStorage|WEBSITE_RUN_FROM_PACKAGE|DATABASE_URL|AZURE_CLIENT_SECRET|AZURE_QUORUM_ENABLED)$/i;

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
  if (
    Object.entries(settings).some(
      ([key, value]) => forbiddenHostSetting.test(key) || typeof value !== 'string',
    )
  )
    throw new Error('Unexpected private intent settings for ' + target);
  const github = Object.keys(settings).filter((key) => /^INTENT_GITHUB_/i.test(key));
  if (
    github.length &&
    (role !== 'controller' || github.length !== 3 || !intentGitHubConfiguration(settings))
  )
    throw new Error('Unexpected GitHub binding for ' + target);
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
  const owned =
    /^(?:AZURE_INTENT_|INTENT_|IntentStorage|AzureFunctionsJobHost__extensions__durableTask__|AZURE_COPILOT_|COPILOT_|AZURE_KEY_VAULT_|AZURE_BLOB_|AZURE_POSTGRES_)/i;
  const [identity] = Object.values(site.identity.userAssignedIdentities);
  if (
    !settings ||
    (binding.drain_client_id && Object.keys(settings).length !== Object.keys(expected).length) ||
    site.properties.defaultHostName !== binding.hostnames[roleName(target)] ||
    (identity.clientId !== undefined &&
      identity.clientId.toLowerCase() !== expected.AzureWebJobsStorage__clientId.toLowerCase()) ||
    Object.entries(expected).some(
      ([key, value]) => typeof value !== 'string' || settings[key] !== value,
    ) ||
    Object.keys(settings).some(
      (key) => forbiddenHostSetting.test(key) || (owned.test(key) && !Object.hasOwn(expected, key)),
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
    intentRouteHash(binding.settings, binding.dashboard) !== binding.pool_settings.route_sha256 ||
    binding.settings['azure-intent-controller'].INTENT_RUNTIME_VERSION !== release.runtime_version
  )
    throw new Error('Expected the approved intent deployment binding and runtime');
  for (const { target } of sites) verifyHostBinding(binding, target);
  if (binding.dashboard !== undefined) {
    const controller = binding.settings['azure-intent-controller'];
    const dashboard = binding.dashboard;
    const identity = ['ENTRA_API_AUDIENCE', 'ENTRA_API_SCOPE', 'ENTRA_PLATFORM_ADMIN_ROLE'];
    const readerFields = ['INTENT_GITHUB_READER_APP_ID', 'INTENT_GITHUB_READER_KEY_ID'];
    const fields = [...identity, 'APPLICATION_ORIGIN', 'INTENT_COPILOT_MODEL', ...readerFields];
    if (
      !binding.drain_client_id ||
      !dashboard ||
      Object.keys(dashboard).some((name) => !fields.includes(name)) ||
      !/^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(dashboard.APPLICATION_ORIGIN) ||
      identity.some((name) => typeof dashboard[name] !== 'string' || !dashboard[name].trim()) ||
      !isPinnedCopilotModel(dashboard.INTENT_COPILOT_MODEL)
    )
      throw new Error('Invalid dashboard binding');
    // Compare the reader against the controller's signing authority without
    // ever forwarding publication credentials to the API.
    const reader = intentGitHubConfiguration({ ...controller, ...dashboard }, true);
    if (!reader && readerFields.some((key) => Object.hasOwn(dashboard, key)))
      throw new Error('Unexpected dashboard reader');
  }
  return poolTarget(binding, release.worker_digest, 'intent');
}

export const intentStages = [
  'worker',
  'applications',
  'readiness',
  'drain',
  'activate',
  'rollback',
];
export const intentMaintenance = (stage) =>
  ['readiness', 'drain', 'activate', 'rollback'].includes(stage);

// Only the worker image, capacity, pool and matching runtime may change.
// Rebuild the permitted source binding and compare it with the protected
// output. Publication must also match the source against the live journal.
function verifySource(binding, source) {
  const settings = structuredClone(binding.settings);
  const controller = settings['azure-intent-controller'];
  controller.INTENT_SESSION_POOL_ORIGIN = source.pool_origin;
  controller.INTENT_RUNTIME_VERSION = intentRuntimeVersion(
    source.settings['azure-intent-controller'].INTENT_RUNTIME_VERSION,
  );
  const expected = {
    ...binding,
    settings,
    worker_digest: source.worker_digest,
    pool_origin: source.pool_origin,
    pool_settings: source.pool_settings,
  };
  if (
    !isDeepStrictEqual(source, expected) ||
    (source.pool_origin === binding.pool_origin && !isDeepStrictEqual(source, binding)) ||
    source.pool_settings.public_key_sha256 !== binding.pool_settings.public_key_sha256 ||
    source.pool_settings.copilot_egress !== binding.pool_settings.copilot_egress
  )
    throw new Error('Unverified intent release source');
  verifyIntentBinding(source, {
    worker_digest: source.worker_digest,
    runtime_version: controller.INTENT_RUNTIME_VERSION,
  });
  return source;
}

export async function preflightIntentRelease({
  stage,
  directory,
  binding,
  revision,
  approvedHash,
  env = process.env,
}) {
  const publish = stage === 'worker';
  if (!intentStages.includes(stage)) throw new Error('Unknown intent release stage');
  const lifecycle = intentMaintenance(stage);
  const rollback = stage === 'rollback';
  const registry = registryTarget(binding);
  // A long-running release must still be drainable after the artifact
  // expires. Drain publishes nothing. The protected hash, revision and
  // complete binding must match the independently anchored current receipt.
  const { release, image } =
    stage === 'drain'
      ? {
          release: {
            worker_digest: binding.worker_digest,
            runtime_version: intentRuntimeVersion(
              binding.settings['azure-intent-controller'].INTENT_RUNTIME_VERSION,
            ),
          },
        }
      : await verifyIntentRelease(directory, revision, approvedHash);
  // Forward publication must match both the trusted checkout and the
  // protected approval. Lifecycle work follows the anchored release hash,
  // even after the default branch has adopted a different catalog.
  const { npm_approval_sha256 } = release;
  if (
    !lifecycle &&
    (release.version !== 2 ||
      npm_approval_sha256 !== env.INTENT_APPROVED_NPM_SHA256 ||
      npm_approval_sha256 !== verifiedCatalog().sha256)
  )
    throw new Error('Missing or mismatched intent npm approval');
  const from = env.INTENT_RELEASE_FROM;
  let pool;
  let sourceBinding = binding;
  if (publish) {
    if (
      binding.kind !== 'intent-worker' ||
      binding.sites !== undefined ||
      binding.settings !== undefined
    )
      throw new Error('Expected a dedicated intent worker publisher');
  } else {
    pool = verifyIntentBinding(binding, release);
    approvedAnchor(env.INTENT_JOURNAL_ANCHOR);
    if (lifecycle && !rollback && from !== approvedHash)
      throw new Error('Expected the current verified intent release');
    if (rollback && (from === 'initial' || from === approvedHash))
      throw new Error('Rollback requires the approved source and last verified release');
    if (
      stage === 'drain' &&
      (!/^[a-f0-9]{40}$/.test(revision) || !/^[a-f0-9]{64}$/.test(approvedHash))
    )
      throw new Error('Invalid intent drain release pins');
    if (lifecycle || Object.hasOwn(binding, 'drain_client_id') || env.INTENT_DRAIN_BINDING) {
      const verifier = verifyIntentDrainTarget(
        binding,
        JSON.parse(env.INTENT_DRAIN_BINDING || 'null'),
      );
      if ((stage === 'applications' || rollback) && env.INTENT_SOURCE_BINDING) {
        sourceBinding = verifySource(binding, JSON.parse(env.INTENT_SOURCE_BINDING));
        verifyIntentDrainTarget(sourceBinding, verifier);
      }
      if (
        !binding.settings['azure-intent-controller'].AzureWebJobsStorage__accountName ||
        ((lifecycle || from !== 'initial') && !env.INTENT_JOURNAL_ANCHOR) ||
        (stage === 'activate' &&
          (env.INTENT_ACTIVATION_ENABLED !== 'true' ||
            binding.pool_settings.copilot_egress === 'disabled')) ||
        (rollback && (env.INTENT_ROLLBACK_ENABLED !== 'true' || !env.INTENT_SOURCE_BINDING))
      )
        throw new Error('Missing protected intent lifecycle settings');
    }
    if (
      !/^(initial|[a-f0-9]{64})$/.test(from) ||
      (stage === 'applications' && from === approvedHash)
    )
      throw new Error('Expected the approved intent source');
  }
  return { registry, release, image, from, pool, sourceBinding };
}

export async function publishIntentRelease({
  stage,
  isolation = false,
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
  drainCredential,
  drainDatabase,
  wait,
  log,
}) {
  const publish = stage === 'worker';
  const lifecycle = intentMaintenance(stage);
  const rollback = stage === 'rollback';
  if (isolation && stage !== 'readiness') throw new Error('Unexpected worker qualification stage');
  const { registry, release, image, from, pool, sourceBinding } = await preflightIntentRelease({
    stage,
    directory,
    binding,
    revision,
    approvedHash,
    env,
  });
  const request = {
    credential: credential ?? federatedCredential(binding, env, getAssertion),
    fetcher,
    signal: AbortSignal.timeout(15 * 60 * 1000),
  };
  const { worker_digest, runtime_version, npm_approval_sha256 } = release;
  const reference = registry.hostname + '/intent-worker@' + worker_digest;
  if (stage !== 'drain')
    await publishRegistryImage(
      registry,
      'intent-worker',
      image,
      publish,
      request,
      registryTransport,
    );
  const receipt = {
    stage,
    revision,
    sha256: approvedHash,
    image: reference,
    ...(npm_approval_sha256 && { npm_approval_sha256 }),
    worker_digest,
    runtime_version,
  };
  if (publish) return receipt;
  const plan = await planIntentRelease({
    stage: rollback ? 'rollback' : lifecycle ? 'lifecycle' : 'applications',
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
  const source = plan.drainSource && binding.drain_client_id ? sourceBinding : binding;
  if (
    plan.drainSource &&
    binding.drain_client_id &&
    (source.worker_digest !== plan.drainSource.worker_digest ||
      source.pool_origin !== plan.drainSource.pool_origin ||
      !isDeepStrictEqual(source.pool_settings, plan.drainSource.pool_settings))
  )
    throw new Error('Unverified intent release source');
  async function verifyPools() {
    const probe = { ...request, isolation, signal: AbortSignal.timeout(30000) };
    await checkPool(binding, pool, reference, probe, 'intent');
    if (source.pool_origin !== binding.pool_origin) {
      await checkPool(
        source,
        poolTarget(source, source.worker_digest, 'intent'),
        registry.hostname + '/intent-worker@' + source.worker_digest,
        probe,
        'intent',
      );
    }
  }
  await verifyPools();
  async function deploy(drain) {
    const controls = lifecycle
      ? intentSiteControls({
          binding,
          source,
          request,
          verifyHost: verifyLiveHost,
          wait,
          approvedHash,
        })
      : undefined;
    let result;
    if (lifecycle && !plan.completed) {
      if (plan.supersede?.at(-1)?.operation === null || plan.resume?.at(-1)?.operation === null)
        throw new Error('Unresolved OneDeploy submission');
      result = await manageIntentSites({ stage, from, controls, plan, drain, verifyPools });
      if (!rollback) {
        const { journal_anchor } = await plan.complete();
        return { ...receipt, ...result, journal_anchor };
      }
    }
    async function verifyStopped() {
      await plan.verifyInventory?.();
      await verifyPools();
      if (drain) await drain.check(null);
    }
    await verifyStopped();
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
      supersede: plan.supersede,
      checkpoint: plan.checkpoint,
      verifyInventory: verifyStopped,
      verifyIntentSite(target, site, settings) {
        verifyLiveHost(binding, target, site, settings);
      },
    });
    await verifyStopped();
    if (rollback) await controls.verifyDashboard(false);
    const { journal_anchor } = await plan.complete(operations);
    return { ...receipt, ...result, operations, journal_anchor };
  }
  if (!binding.drain_client_id) return deploy();
  return withVerifiedIntentDrain(
    {
      source,
      target: binding,
      env,
      getAssertion,
      fetcher,
      credential: drainCredential,
      database: drainDatabase,
      isolation,
    },
    deploy,
  );
}
