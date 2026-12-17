import { PlatformError } from '../contracts.js';

const requireSetting = (env) => (name) => {
  const value = env[name];
  if (!value) throw new PlatformError('AZURE_CONFIGURATION_REQUIRED', `${name} is required`, 503);
  return value;
};
export function azureDatabaseConfiguration(env) {
  const required = requireSetting(env);
  if (required('PLATFORM_PROVIDER') !== 'azure')
    throw new PlatformError(
      'PLATFORM_MISMATCH',
      'The Azure host must explicitly select azure',
      503,
    );
  return {
    provider: 'azure',
    binding: {
      provider: 'azure',
      adapterVersion: 1,
      schemaVersion: 1,
      workflowHost: 'azure-durable',
      workflowVersion: required('AZURE_WORKFLOW_VERSION'),
      runtimeProfile: required('AZURE_RUNTIME_PROFILE'),
    },
    database: {
      connectionString: required('AZURE_POSTGRES_URL'),
      ssl: { rejectUnauthorized: true },
    },
  };
}

export function azureBusinessRoleMappings(env) {
  if (env.ENTRA_BUSINESS_ROLE_MAPPINGS !== undefined) {
    try {
      return JSON.parse(env.ENTRA_BUSINESS_ROLE_MAPPINGS);
    } catch {
      throw new PlatformError(
        'AZURE_CONFIGURATION_REQUIRED',
        'ENTRA_BUSINESS_ROLE_MAPPINGS must be JSON',
        503,
      );
    }
  }
}

export function azurePlatformConfiguration(env = process.env) {
  const database = azureDatabaseConfiguration(env);
  const required = requireSetting(env);
  const businessRoleMappings = azureBusinessRoleMappings(env);
  return {
    ...database,
    managedIdentityClientId: required('AZURE_CONTROL_CLIENT_ID'),
    businessRoleMappings,
    identity: {
      tenantId: required('ENTRA_TENANT_ID'),
      audience: required('ENTRA_API_AUDIENCE'),
      requiredScope: required('ENTRA_API_SCOPE'),
      adminRole: required('ENTRA_PLATFORM_ADMIN_ROLE'),
    },
    blobs: { endpoint: required('AZURE_BLOB_ENDPOINT'), containerName: 'artifacts' },
    ...(env.YJS_TOKEN_SECRET_NAME
      ? {
          collaboration: {
            vaultUrl: required('AZURE_KEY_VAULT_URL'),
            secret: {
              name: env.YJS_TOKEN_SECRET_NAME,
              version: required('YJS_TOKEN_SECRET_VERSION'),
            },
          },
        }
      : {}),
    ...(env.AZURE_WEB_PUBSUB_ENDPOINT
      ? {
          realtime: {
            endpoint: env.AZURE_WEB_PUBSUB_ENDPOINT,
            hub: required('AZURE_WEB_PUBSUB_HUB'),
          },
        }
      : {}),
  };
}
