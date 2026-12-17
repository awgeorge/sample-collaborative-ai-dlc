import { createHash } from 'node:crypto';
import { PlatformError } from '../shared/platform/contracts.js';

export { azurePlatformConfiguration as azureApiConfiguration } from '../shared/platform/azure/configuration.js';

// These are the host.json overrides read by the Functions host itself. The
// extension and both durableClient inputs must use the same storage and hub.
const durable = 'AzureFunctionsJobHost__extensions__durableTask__';
export function quorumTaskHub(env) {
  const name = env[durable + 'hubName'];
  const blob = /^https:\/\/([a-z0-9]{3,24})\.blob\.core\.windows\.net\/?$/.exec(
    env.QuorumStorage__blobServiceUri,
  );
  const account = blob?.[1];
  if (
    !/^[A-Za-z][A-Za-z0-9]{2,44}$/.test(name ?? '') ||
    env[durable + 'storageProvider__connectionName'] !== 'QuorumStorage' ||
    env[durable + 'storageProvider__connectionStringName'] !== undefined ||
    (env[durable + 'storageProvider__type'] ?? 'azureStorage') !== 'azureStorage' ||
    env.QuorumStorage !== undefined ||
    env.QuorumStorage__credential !== 'managedidentity' ||
    env.QuorumStorage__clientId !== env.AZURE_CONTROL_CLIENT_ID ||
    !env.AZURE_CONTROL_CLIENT_ID ||
    !account ||
    ['queue', 'table'].some(
      (service) =>
        env[`QuorumStorage__${service}ServiceUri`]?.replace(/\/$/, '') !==
        `https://${account}.${service}.core.windows.net`,
    )
  )
    throw new PlatformError(
      'QUORUM_HUB_REQUIRED',
      'Configure a dedicated Quorum task hub and managed identity storage',
      503,
    );
  return { name, account };
}

export function azureQuorumConfiguration(env = process.env) {
  if (env.AZURE_QUORUM_ENABLED === undefined || env.AZURE_QUORUM_ENABLED === 'false')
    return undefined;
  const taskHub = quorumTaskHub(env);
  const origin = env.QUORUM_MODEL_ORIGIN;
  const audience = env.QUORUM_MODEL_AUDIENCE;
  const oauthClientId = env.COPILOT_OAUTH_CLIENT_ID;
  const clientId = env.AZURE_CONTROL_CLIENT_ID;
  const tenantId = env.ENTRA_TENANT_ID;
  if (
    env.AZURE_QUORUM_ENABLED !== 'true' ||
    env.PLATFORM_PROVIDER !== 'azure' ||
    !/^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(origin ?? '') ||
    !URL.canParse(origin) ||
    new URL(origin).origin !== origin ||
    !/^[a-zA-Z0-9._-]+$/.test(oauthClientId ?? '') ||
    ![clientId, tenantId, audience].every((id) =>
      /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(id ?? ''),
    ) ||
    audience === env.ENTRA_API_AUDIENCE ||
    audience === clientId
  )
    throw new PlatformError(
      'QUORUM_CONFIGURATION_REQUIRED',
      'Configure the private Quorum model service and identity',
      503,
    );
  const route = createHash('sha256')
    .update(
      JSON.stringify([
        taskHub.name,
        taskHub.account,
        origin,
        audience,
        tenantId,
        clientId,
        oauthClientId,
      ]),
    )
    .digest('hex');
  return { taskHub, origin, audience, tenantId, clientId, profile: { route, oauthClientId } };
}
