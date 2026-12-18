import { app } from '@azure/functions';
import { functionTelemetry } from '../shared/platform/azure/telemetry.js';
import { intentHostConfiguration } from '../shared/platform/azure/intent-configuration.js';
import { createIntentGitHubAccess } from '../shared/platform/azure/intent-github.js';
import { intentRuntimeVersion } from '../shared/platform/azure/intent-routes.js';
import { isSessionPoolOrigin } from '../shared/platform/azure/quorum-configuration.js';
import { intentTaskHub } from './config.js';
import { registerIntentController } from './functions.js';
import { openIntentHost } from './intent-host.js';

export async function startIntentController(env, { pool, getClient } = {}) {
  const config = intentHostConfiguration(env, 'CONTROLLER');
  if (!config) return;
  const taskHub = intentTaskHub(env);
  const poolOrigin = env.INTENT_SESSION_POOL_ORIGIN;
  const runtimeVersion = intentRuntimeVersion(env.INTENT_RUNTIME_VERSION);
  if (
    !isSessionPoolOrigin(poolOrigin) ||
    poolOrigin === env.QUORUM_SESSION_POOL_ORIGIN ||
    taskHub.account === env.QUORUM_STORAGE_ACCOUNT ||
    env.QuorumStorage__blobServiceUri?.replace(/\/$/, '') ===
      env.IntentStorage__blobServiceUri.replace(/\/$/, '')
  )
    throw new TypeError('Separate intent pool and task hub storage are required');
  await openIntentHost({ env, pool, clientId: config.clientId }, ({ platform, credential }) => {
    registerIntentController({
      telemetry: functionTelemetry(app, 'aidlc-intent-controller', env),
      platform,
      taskHub,
      getClient,
      intentWorker: {
        githubAccess: createIntentGitHubAccess({ env, credential }),
        credential,
        poolOrigin,
        runtimeVersion,
        keyId: config.keyId,
        ...config.endpoints,
      },
    });
  });
}

await startIntentController(process.env);
