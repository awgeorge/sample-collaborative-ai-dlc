import { ClientAssertionCredential, WorkloadIdentityCredential } from '@azure/identity';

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

export function verifyReleaseIdentity(binding, env) {
  if (
    env.AZURE_SUBSCRIPTION_ID !== binding.subscription_id ||
    env.AZURE_TENANT_ID !== binding.tenant_id ||
    env.AZURE_CLIENT_ID !== binding.client_id ||
    env.AZURE_KUBERNETES_TOKEN_PROXY
  )
    throw new Error('Expected the deployment workload identity and explicit subscription');
}

export function federatedCredential(binding, env, getAssertion) {
  verifyReleaseIdentity(binding, env);
  if (!env.AZURE_FEDERATED_TOKEN_FILE && !getAssertion)
    throw new Error('Expected the deployment workload identity and explicit subscription');
  const authorityHost = 'https://login.microsoftonline.com';
  if (getAssertion)
    return new ClientAssertionCredential(binding.tenant_id, binding.client_id, getAssertion, {
      authorityHost,
    });
  return new WorkloadIdentityCredential({
    tenantId: binding.tenant_id,
    clientId: binding.client_id,
    federatedTokenFilePath: env.AZURE_FEDERATED_TOKEN_FILE,
    authorityHost,
  });
}

export const drainTarget = (binding, verifier) => validateDrainTarget(binding, verifier, 'quorum');
export const intentDrainTarget = (binding, verifier) =>
  validateDrainTarget(binding, verifier, 'intent');
function validateDrainTarget(binding, verifier, kind) {
  const { prefix } = binding;
  if (
    releaseGroup(verifier) !== releaseGroup(binding) ||
    binding.tenant_id !== verifier.tenant_id ||
    binding.client_id.toLowerCase() === verifier.client_id.toLowerCase() ||
    verifier.database_host !== prefix + '-postgres.postgres.database.azure.com' ||
    verifier.database_name !== 'aidlc' ||
    verifier.database_user !== prefix + '-' + kind + '-drain' ||
    verifier.storage_account !== prefix + (kind === 'intent' ? 'ijobs' : 'qjobs') ||
    !Number.isInteger(verifier.partition_count) ||
    verifier.partition_count < 1 ||
    verifier.partition_count > 16 ||
    !/^[A-Za-z][A-Za-z0-9]{2,44}$/.test(verifier.hub_name ?? '')
  )
    throw new Error(
      kind === 'intent' ? 'Unexpected intent drain binding' : 'Unexpected Quorum drain binding',
    );
  return verifier;
}
