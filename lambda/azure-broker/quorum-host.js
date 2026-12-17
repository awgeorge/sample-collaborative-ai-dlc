import { app } from '@azure/functions';
import { ManagedIdentityCredential } from '@azure/identity';
import { createAzurePlatform } from '../shared/platform/azure/index.js';
import { azurePlatformConfiguration } from '../shared/platform/azure/configuration.js';
import {
  isApplicationId,
  quorumModelConfiguration,
} from '../shared/platform/azure/quorum-configuration.js';
import { createAzureSecretStore } from '../shared/platform/azure/secrets.js';
import { createDatabase } from '../shared/platform/postgres/database.js';
import { createCopilotAuthorizationRepository } from '../shared/platform/postgres/copilot-authorizations.js';
import { createAzureGrantKeys } from '../shared/platform/azure/grants.js';
import { createAzureQuorumRunner } from './quorum-runner.js';
import { createQuorumModelApi } from './quorum.js';

// The isolated runtime bootstrap explicitly registers this private app. The
// browser consent package has no model route or invocation capability.
export async function registerQuorumModelHost({
  invokeIsolated,
  useSessionPool = false,
  env = process.env,
  pool: providedPool,
}) {
  if (useSessionPool === true ? invokeIsolated !== undefined : typeof invokeIsolated !== 'function')
    throw new TypeError('An isolated Copilot runner is required');
  const config = quorumModelConfiguration(env, {
    name: env.QUORUM_HUB_NAME,
    account: env.QUORUM_STORAGE_ACCOUNT,
  });
  if (Boolean(config.session) !== (useSessionPool === true))
    throw new TypeError('The private Quorum runner must match its captured session configuration');
  const clientId = env.AZURE_QUORUM_CLIENT_ID?.toLowerCase();
  if (
    !isApplicationId(clientId) ||
    clientId === config.clientId ||
    clientId === env.AZURE_BROKER_CLIENT_ID?.toLowerCase()
  )
    throw new TypeError('A separate private Quorum identity is required');
  const { database, binding, identity, blobs, businessRoleMappings } =
    azurePlatformConfiguration(env);
  const credential = new ManagedIdentityCredential({ clientId });
  const runner = config.session
    ? createAzureQuorumRunner({
        poolOrigin: config.session.poolOrigin,
        credential,
        sign: createAzureGrantKeys({ keyId: config.session.keyId, credential }).sign,
      })
    : invokeIsolated;
  const secrets = createAzureSecretStore({ vaultUrl: env.AZURE_KEY_VAULT_URL, credential });
  const pool =
    providedPool ??
    createDatabase({
      ...database,
      provider: 'azure',
      password: async () =>
        (await credential.getToken('https://ossrdbms-aad.database.windows.net/.default')).token,
    });
  const close = () => (providedPool ? Promise.resolve() : pool.end());
  try {
    const platform = await createAzurePlatform({
      pool,
      binding,
      identity,
      blobs,
      businessRoleMappings,
      managedIdentityClientId: clientId,
      credential,
      quorum: config.profile,
    });
    const handler = createQuorumModelApi({
      identity: config,
      activities: platform.controllerActivities,
      copilot: { repository: createCopilotAuthorizationRepository(pool), secrets },
      invokeIsolated: runner,
    });
    app.http('quorum-model', {
      route: 'quorum/invoke',
      authLevel: 'anonymous',
      methods: ['POST'],
      handler,
    });
    app.hook.appTerminate(close);
  } catch (error) {
    await close();
    throw error;
  }
}
