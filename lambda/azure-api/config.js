import { createGitHubIssues } from '../shared/platform/intent-github-issues.js';
import { createIntentGitHubAccess } from '../shared/platform/azure/intent-github.js';
import { intentRoute } from './intent-client.js';
import { intentGitHubBindings } from '../shared/platform/intent-github.js';
import { quorumModelConfiguration } from '../shared/platform/azure/quorum-configuration.js';
import { PlatformError } from '../shared/platform/contracts.js';

export { azurePlatformConfiguration as azureApiConfiguration } from '../shared/platform/azure/configuration.js';

// These are the host.json overrides read by the Functions host itself. The
// extension and both durableClient inputs must use the same storage and hub.
const durable = 'AzureFunctionsJobHost__extensions__durableTask__';
export function quorumTaskHub(env, expectedPartitions) {
  return taskHub(env, 'Quorum', env.AZURE_CONTROL_CLIENT_ID, expectedPartitions);
}

export function intentTaskHub(env) {
  return taskHub(env, 'Intent', env.AZURE_INTENT_CONTROLLER_CLIENT_ID);
}

function taskHub(env, host, clientId, expectedPartitions) {
  const storage = host + 'Storage';
  const provider = durable + 'storageProvider__';
  const partitions = env[provider + 'partitionCount'] ?? '4';
  const name = env[durable + 'hubName'];
  const blob = /^https:\/\/([a-z0-9]{3,24})\.blob\.core\.windows\.net\/?$/.exec(
    env[storage + '__blobServiceUri'],
  );
  const account = blob?.[1];
  if (
    !/^[A-Za-z][A-Za-z0-9]{2,44}$/.test(name ?? '') ||
    !/^(?:[1-9]|1[0-6])$/.test(partitions) ||
    (expectedPartitions !== undefined && partitions !== String(expectedPartitions)) ||
    env[provider + 'trackingStoreConnectionName'] !== undefined ||
    env[provider + 'trackingStoreConnectionStringName'] !== undefined ||
    env[provider + 'trackingStoreNamePrefix'] !== undefined ||
    env[provider + 'connectionName'] !== storage ||
    env[provider + 'connectionStringName'] !== undefined ||
    (env[provider + 'type'] ?? 'azureStorage') !== 'azureStorage' ||
    env[storage] !== undefined ||
    env[storage + '__credential'] !== 'managedidentity' ||
    env[storage + '__clientId'] !== clientId ||
    !clientId ||
    !account ||
    ['queue', 'table'].some(
      (service) =>
        env[`${storage}__${service}ServiceUri`]?.replace(/\/$/, '') !==
        `https://${account}.${service}.core.windows.net`,
    )
  )
    throw new PlatformError(
      `${host.toUpperCase()}_HUB_REQUIRED`,
      `Configure a dedicated ${host} task hub and managed identity storage`,
      503,
    );
  return { name, account };
}

export function azureQuorumConfiguration(env = process.env) {
  if (env.AZURE_QUORUM_ENABLED === undefined || env.AZURE_QUORUM_ENABLED === 'false')
    return undefined;
  const configuration = quorumModelConfiguration(env, quorumTaskHub(env));
  const release = env.QUORUM_RELEASE_SHA256;
  if (release !== undefined) {
    if (!/^[0-9a-f]{64}$/.test(release))
      throw new PlatformError('INVALID_QUORUM_RELEASE', 'Invalid Quorum release pin', 503);
    configuration.profile.releaseSha256 = release;
  }
  return configuration;
}

// The API submits a PostgreSQL outbox entry. Only the private controller
// needs a Durable client or task-hub data permissions.
export function azureIntentLaunchConfiguration(env = process.env, credential) {
  if (env.AZURE_INTENT_START_ENABLED === undefined || env.AZURE_INTENT_START_ENABLED === 'false')
    return;
  const account = env.INTENT_STORAGE_ACCOUNT;
  if (
    env.AZURE_INTENT_START_ENABLED !== 'true' ||
    !account ||
    account === env.QUORUM_STORAGE_ACCOUNT ||
    ['blob', 'table', 'queue'].some(
      (service) =>
        env[`QuorumStorage__${service}ServiceUri`]?.replace(/\/$/, '') ===
        `https://${account}.${service}.core.windows.net`,
    )
  )
    throw new PlatformError('INVALID_INTENT_PROFILE', 'A dedicated intent route is required', 503);
  const github = intentGitHubBindings(env);
  const issues =
    github?.some((b) => b.issueReaderInstallationId) &&
    createGitHubIssues({
      bindings: github,
      origin: env.APPLICATION_ORIGIN,
      access: createIntentGitHubAccess({ env, credential, issueReader: true }),
    });
  return {
    ...(issues && { issues }),
    ...(github && { github }),
    route: intentRoute({ name: env.INTENT_HUB_NAME, account }),
    model: env.INTENT_COPILOT_MODEL,
    oauthClientId: env.COPILOT_OAUTH_CLIENT_ID,
    releaseSha256: env.INTENT_RELEASE_SHA256,
  };
}
