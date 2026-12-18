import { functionTelemetry } from '../shared/platform/azure/telemetry.js';
import { app } from '@azure/functions';
import { ManagedIdentityCredential } from '@azure/identity';
import { createDatabase, verifyDatabase } from '../shared/platform/postgres/database.js';
import { azureDatabaseConfiguration } from '../shared/platform/azure/configuration.js';
import { createAzureSecretStore } from '../shared/platform/azure/secrets.js';
import { createAzureGrantKeys, keyReference } from '../shared/platform/azure/grants.js';
import { intentHostConfiguration } from '../shared/platform/azure/intent-configuration.js';
import { intentRoutes } from '../shared/platform/azure/intent-routes.js';
import { createIntentCopilotApi } from './intent-copilot.js';

// This package has no consent routes. Give its identity only public key
// reads, user token reads and the required PostgreSQL access.
export async function startIntentBroker(env) {
  const config = intentHostConfiguration(env, 'BROKER');
  if (!config) return;
  const { clientId, keyId } = config;
  const vaultUrl = env.AZURE_COPILOT_TOKEN_VAULT_URL;
  const oauthClientId = env.COPILOT_OAUTH_CLIENT_ID;
  if (
    !vaultUrl ||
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
    const telemetry = functionTelemetry(app, 'aidlc-intent-broker', env);
    app.http('intent-copilot-redemption', {
      route: intentRoutes.copilot,
      methods: ['POST'],
      authLevel: 'anonymous',
      handler: telemetry.http(
        'copilot.redeem',
        createIntentCopilotApi({ pool, binding, publicKeyFor, oauthClientId, secrets }),
      ),
    });
    app.hook.appTerminate(() => pool.end());
  } catch (error) {
    await pool.end();
    throw error;
  }
}

await startIntentBroker(process.env);
