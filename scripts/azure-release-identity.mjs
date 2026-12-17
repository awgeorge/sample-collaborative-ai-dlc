import { WorkloadIdentityCredential } from '@azure/identity';

export const management = 'https://management.azure.com';
export const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

export function releaseGroup(binding) {
  const { prefix, subscription_id, tenant_id, client_id } = binding;
  if (
    ![subscription_id, tenant_id, client_id].every(
      (id) => typeof id === 'string' && uuid.test(id),
    ) ||
    !/^[a-z][a-z0-9]{5,15}$/.test(prefix)
  )
    throw new Error('Invalid Quorum deployment binding');
  return '/subscriptions/' + subscription_id + '/resourceGroups/' + prefix + '-platform';
}

export function federatedCredential(binding, env) {
  if (
    env.AZURE_SUBSCRIPTION_ID !== binding.subscription_id ||
    env.AZURE_TENANT_ID !== binding.tenant_id ||
    env.AZURE_CLIENT_ID !== binding.client_id ||
    !env.AZURE_FEDERATED_TOKEN_FILE ||
    env.AZURE_KUBERNETES_TOKEN_PROXY
  )
    throw new Error('Expected the deployment workload identity and explicit subscription');
  return new WorkloadIdentityCredential({
    tenantId: binding.tenant_id,
    clientId: binding.client_id,
    federatedTokenFilePath: env.AZURE_FEDERATED_TOKEN_FILE,
    authorityHost: 'https://login.microsoftonline.com',
  });
}
