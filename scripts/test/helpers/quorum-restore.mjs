export function restorePlan(source, target, active = source) {
  const hosts = [
    ['quorum["private"]', 'azure-quorum'],
    ['applications["api"]', 'azure-api'],
  ];
  return {
    format_version: '1.2',
    complete: true,
    applyable: active !== target,
    errored: false,
    output_changes: {
      quorum_drain: {
        before: drainBinding(source),
        after: drainBinding(source),
        after_unknown: false,
      },
      quorum_deployment: { before: active, after: target, after_unknown: false },
    },
    resource_changes: hosts.map(([resource, name]) => {
      const site = (binding) => ({
        id: binding.sites[name],
        enabled: false,
        public_network_access_enabled: false,
        app_settings: {
          AZURE_QUORUM_ENABLED: 'false',
          QUORUM_SESSION_POOL_ORIGIN: binding.pool_origin,
          QUORUM_SESSION_SIGNING_KEY_ID: 'fixture-key-id',
        },
      });
      return {
        address: 'azurerm_function_app_flex_consumption.' + resource,
        change: {
          actions: [active === target ? 'no-op' : 'update'],
          before: site(active),
          after: site(target),
          after_unknown: { app_settings: {} },
        },
      };
    }),
  };
}

export function restoreEnvironment(source, target) {
  return {
    QUORUM_RESTORE_BACKEND: JSON.stringify({
      storage_account_name: 'fixturestate',
      container_name: 'tfstate',
      key: 'azure/foundation.tfstate',
    }),
    QUORUM_RESTORE_TFVARS: JSON.stringify({
      name: source.prefix,
      subscription_id: source.subscription_id,
      tenant_id: source.tenant_id,
      deployer_client_id: source.client_id,
      quorum_host: { hub_name: drainBinding(source).hub_name },
      quorum_drain_verifier: { client_id: drainBinding(source).client_id },
      quorum: {
        worker_digest: target.worker_digest,
        max_sessions: target.pool_settings.max_sessions,
        additional_workers: { [source.worker_digest]: source.pool_settings.max_sessions },
        active_worker_digest: source.worker_digest,
        copilot_egress: source.pool_settings.copilot_egress,
      },
    }),
  };
}

export function drainBinding(source) {
  const { prefix, subscription_id, tenant_id } = source;
  return {
    prefix,
    subscription_id,
    tenant_id,
    client_id: '99999999-7777-0000-0000-000000000001',
    hub_name: 'QuorumEditV1',
    partition_count: 4,
    storage_account: prefix + 'qjobs',
    database_host: prefix + '-postgres.postgres.database.azure.com',
    database_name: 'aidlc',
    database_user: prefix + '-quorum-drain',
  };
}

export function queueInventory(verifier) {
  const id =
    '/subscriptions/' +
    verifier.subscription_id +
    '/resourceGroups/' +
    verifier.prefix +
    '-platform/providers/Microsoft.Storage/storageAccounts/' +
    verifier.storage_account +
    '/queueServices/default/queues';
  const names = [
    verifier.hub_name.toLowerCase() + '-workitems',
    ...Array.from(
      { length: verifier.partition_count },
      (_, i) => verifier.hub_name.toLowerCase() + '-control-' + String(i).padStart(2, '0'),
    ),
  ];
  return { value: names.map((name) => ({ id: id + '/' + name, name })).toReversed() };
}

export function queueDepth(count) {
  return new Response(null, { headers: { 'x-ms-approximate-messages-count': String(count) } });
}
