import { app } from '@azure/functions';
import { ManagedIdentityCredential } from '@azure/identity';
import { createDatabase, verifyDatabase } from '../shared/platform/postgres/database.js';
import { azureDatabaseConfiguration } from '../shared/platform/azure/configuration.js';
import { createAzureSecretStore } from '../shared/platform/azure/secrets.js';
import { createAzureGrantKeys, keyReference } from '../shared/platform/azure/grants.js';
import { isApplicationId } from '../shared/platform/azure/quorum-configuration.js';
import { createIntentCopilotApi } from './intent-copilot.js';

// This package has no consent routes. Give its identity only public key
// reads, user token reads and the required PostgreSQL access.
export async function startIntentBroker(env) {
  if (env.AZURE_INTENT_BROKER_ENABLED === undefined || env.AZURE_INTENT_BROKER_ENABLED === 'false')
    return;
  const clientId = env.AZURE_INTENT_BROKER_CLIENT_ID?.toLowerCase();
  const keyId = env.INTENT_SESSION_SIGNING_KEY_ID;
  const vaultUrl = env.AZURE_COPILOT_TOKEN_VAULT_URL;
  const oauthClientId = env.COPILOT_OAUTH_CLIENT_ID;
  if (
    env.AZURE_INTENT_BROKER_ENABLED !== 'true' ||
    !isApplicationId(clientId) ||
    !isApplicationId(env.AZURE_CONTROL_CLIENT_ID) ||
    !isApplicationId(env.AZURE_BROKER_CLIENT_ID) ||
    [env.AZURE_CONTROL_CLIENT_ID, env.AZURE_BROKER_CLIENT_ID, env.AZURE_QUORUM_CLIENT_ID].some(
      (id) => clientId === id?.toLowerCase(),
    ) ||
    !keyId ||
    !vaultUrl ||
    !oauthClientId ||
    !env.AZURE_KEY_VAULT_URL ||
    new URL(vaultUrl).origin === new URL(env.AZURE_KEY_VAULT_URL).origin ||
    new URL(vaultUrl).origin === keyReference(keyId).origin
  )
    throw new TypeError(
      'A separate private intent broker identity, token vault and verification key are required',
    );
  const { database, binding } = azureDatabaseConfiguration(env);
  const credential = new ManagedIdentityCredential({ clientId });
  const { publicKeyFor } = createAzureGrantKeys({ keyId, credential });
  const secrets = createAzureSecretStore({ vaultUrl, credential });
  const pool = createDatabase({
    ...database,
    provider: 'azure',
    password: async () =>
      (await credential.getToken('https://ossrdbms-aad.database.windows.net/.default')).token,
  });
  try {
    await verifyDatabase(pool);
    app.http('intent-copilot-redemption', {
      route: 'intent/copilot',
      methods: ['POST'],
      authLevel: 'anonymous',
      handler: createIntentCopilotApi({ pool, binding, publicKeyFor, oauthClientId, secrets }),
    });
    app.hook.appTerminate(() => pool.end());
  } catch (error) {
    await pool.end();
    throw error;
  }
}

await startIntentBroker(process.env);
