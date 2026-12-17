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
  return quorumModelConfiguration(env, quorumTaskHub(env));
}
