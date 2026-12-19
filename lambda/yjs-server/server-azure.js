import { createTelemetry } from '../shared/platform/azure/telemetry.js';
import { ManagedIdentityCredential } from '@azure/identity';
import { createDatabase } from '../shared/platform/postgres/database.js';
import { createAzurePlatform } from '../shared/platform/azure/index.js';
import { azureYjsConfiguration } from './azure-config.js';
import { createAzureSecretStore } from '../shared/platform/azure/secrets.js';
import { createPlatformCollaborationServer } from './platform-service.js';
import { PostgresStore } from './postgres-store.js';

const { options, config, singleReplica } = azureYjsConfiguration(process.env);
const credential = new ManagedIdentityCredential({ clientId: options.managedIdentityClientId });
const telemetry = createTelemetry('aidlc-yjs');
const pool = createDatabase({
  ...options.database,
  provider: 'azure',
  password: async () =>
    (await credential.getToken('https://ossrdbms-aad.database.windows.net/.default')).token,
});
let service;
try {
  const platform = await createAzurePlatform({
    ...options,
    collaboration: undefined,
    pool,
    credential,
  });
  const secret = await createAzureSecretStore({
    vaultUrl: options.collaboration.vaultUrl,
    credential,
  }).get(options.collaboration.secret);
  service = createPlatformCollaborationServer({
    platform,
    config,
    secret,
    singleReplica,
    id: process.env.YJS_INSTANCE_ID,
    address: process.env.YJS_ADVERTISE_ADDRESS,
    telemetry,
    store: new PostgresStore({ pool, blobs: platform.blobs, telemetry }),
  });
  await service.listen();
} catch (error) {
  await Promise.all([pool.end(), telemetry.shutdown()]);
  throw error;
}
console.info('Azure Yjs listening with persistent ownership', { port: config.port });
for (const signal of ['SIGTERM', 'SIGINT'])
  process.once(signal, () => {
    const deadline = setTimeout(() => process.exit(1), config.shutdownMs + 1000);
    deadline.unref();
    service
      .close()
      .finally(() => Promise.all([pool.end(), telemetry.shutdown()]))
      .then(
        () => process.exit(0),
        (error) => {
          console.error('Azure Yjs shutdown failed', { code: error.code ?? error.name });
          process.exit(1);
        },
      );
  });
