import { app } from '@azure/functions';
import { ManagedIdentityCredential } from '@azure/identity';
import {
  azureDatabaseConfiguration,
  azureBusinessRoleMappings,
} from '../shared/platform/azure/configuration.js';
import { createAzureBlobStore } from '../shared/platform/azure/blob.js';
import { createPostgresPlatform } from '../shared/platform/postgres/index.js';
import { createDatabase } from '../shared/platform/postgres/database.js';

// No browser authentication, user vault, or realtime credentials on these hosts.
export async function openIntentHost({ env, clientId, pool: providedPool }, register) {
  const { database, binding } = azureDatabaseConfiguration(env);
  const credential = new ManagedIdentityCredential({ clientId });
  const blobs = createAzureBlobStore({
    endpoint: env.AZURE_BLOB_ENDPOINT,
    containerName: 'artifacts',
    credential,
  });
  const mappings = azureBusinessRoleMappings(env);
  if (mappings !== undefined && !env.ENTRA_TENANT_ID)
    throw new TypeError('Business roles require the workforce tenant');
  const pool =
    providedPool ??
    createDatabase({
      ...database,
      provider: 'azure',
      password: async () =>
        (await credential.getToken('https://ossrdbms-aad.database.windows.net/.default')).token,
    });
  const close = async () => {
    if (!providedPool) await pool.end();
  };
  try {
    const platform = await createPostgresPlatform({
      provider: 'azure',
      pool,
      binding,
      blobs,
      businessRoles:
        mappings === undefined
          ? undefined
          : { issuer: `https://login.microsoftonline.com/${env.ENTRA_TENANT_ID}/v2.0`, mappings },
    });
    register({ platform, pool, credential });
    app.hook.appTerminate(close);
  } catch (error) {
    await close();
    throw error;
  }
}
