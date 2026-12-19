import { azurePlatformConfiguration } from '../shared/platform/azure/configuration.js';
import { readConfig } from './config.js';

export function azureYjsConfiguration(env) {
  if (!env.AZURE_YJS_CLIENT_ID) throw new Error('AZURE_YJS_CLIENT_ID is required');
  const options = azurePlatformConfiguration({
    ...env,
    AZURE_CONTROL_CLIENT_ID: env.AZURE_YJS_CLIENT_ID,
  });
  const config = readConfig(env);
  const singleReplica = env.YJS_SINGLE_REPLICA === 'true';
  if (
    !options.collaboration ||
    (!singleReplica && (!env.YJS_INSTANCE_ID || !env.YJS_ADVERTISE_ADDRESS)) ||
    !env.YJS_BIND_HOST ||
    !config.clusterEnabled
  )
    throw new Error(
      'Azure Yjs requires explicit identity, network, secret and persistent-cluster configuration',
    );
  return { options, config, singleReplica };
}
