import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual as equal, promisify } from 'node:util';
import { copyAzureFoundation } from './azure-terraform.mjs';

const run = promisify(execFile);
const hosts = new Map([
  ['azurerm_function_app_flex_consumption.quorum["private"]', 'azure-quorum'],
  ['azurerm_function_app_flex_consumption.applications["api"]', 'azure-api'],
]);
const route = 'QUORUM_SESSION_POOL_ORIGIN';
const unknown = (value) =>
  value === true || (value && typeof value === 'object' && Object.values(value).some(unknown));

function assertRouteOnly(resource, source, target, retry) {
  const { before, after, after_unknown, actions } = resource.change;
  const site = hosts.get(resource.address);
  // Terraform can recompute read-only provider outputs during an update.
  // All configurable attributes, including the full settings map, must be known.
  const computed = [
    'custom_domain_verification_id',
    'default_hostname',
    'hosting_environment_id',
    'kind',
    'outbound_ip_address_list',
    'outbound_ip_addresses',
    'possible_outbound_ip_address_list',
    'possible_outbound_ip_addresses',
    'site_credential',
  ];
  const configurable = (value) =>
    Object.fromEntries(Object.entries(value).filter(([name]) => !computed.includes(name)));
  const previous = before?.app_settings?.[route];
  if (
    !before ||
    !after ||
    before.id !== source.sites[site] ||
    before.enabled !== false ||
    before.public_network_access_enabled !== false ||
    before.app_settings?.AZURE_QUORUM_ENABLED !== 'false' ||
    (previous !== source.pool_origin && !(retry && previous === target.pool_origin)) ||
    !equal(actions, [previous === target.pool_origin ? 'no-op' : 'update']) ||
    after_unknown === true ||
    unknown(configurable(after_unknown ?? {})) ||
    !equal(configurable(after), {
      ...configurable(before),
      app_settings: { ...before.app_settings, [route]: target.pool_origin },
    })
  )
    throw new Error('Expected only a stopped Quorum host route change');
}

// Inspect the complete saved plan. Never use -target, suppress refresh or
// permit an unrelated replacement, even if the output binding looks correct.
export function checkRestorationPlan(plan, source, target, retry, routes) {
  const binding = plan.output_changes?.quorum_deployment;
  if (
    !plan.format_version?.startsWith('1.') ||
    plan.complete !== true ||
    plan.errored !== false ||
    plan.resource_drift?.length ||
    plan.deferred_changes?.length ||
    plan.action_invocations?.length ||
    !binding ||
    unknown(binding.after_unknown) ||
    !(equal(binding.before, source) || (retry && equal(binding.before, target))) ||
    !equal(binding.after, target)
  )
    throw new Error('Unexpected Quorum restoration plan or binding');

  const remaining = new Set(hosts.keys());
  let update = !equal(binding.before, target);
  for (const resource of plan.resource_changes) {
    if (resource.previous_address || resource.change.importing)
      throw new Error('Unexpected Terraform move or import');
    if (remaining.delete(resource.address)) {
      assertRouteOnly(resource, source, target, retry);
      const site = hosts.get(resource.address);
      if (routes?.[site] !== resource.change.before.app_settings[route])
        throw new Error('Unverified restored route for ' + site);
      if (resource.change.actions[0] === 'update') update = true;
    } else if (!equal(resource.change.actions, ['no-op'])) {
      throw new Error('Unexpected infrastructure changes during Quorum restoration');
    }
  }
  if (remaining.size || plan.applyable !== update)
    throw new Error('Incomplete Quorum restoration plan');
  return update;
}

// Before authentication we know the candidate digest. Only the journal
// can supply its retained capacity and settings for the final comparison.
export function restoreInputs(env, source, digest, verifier) {
  const backend = JSON.parse(env.QUORUM_RESTORE_BACKEND);
  const variables = JSON.parse(env.QUORUM_RESTORE_TFVARS);
  const { quorum } = variables;
  const limit = (digest) =>
    quorum.worker_digest === digest ? quorum.max_sessions : quorum.additional_workers?.[digest];
  if (
    !Object.values(backend).every((value) => typeof value === 'string') ||
    !/^[a-z0-9]{3,24}$/.test(backend.storage_account_name ?? '') ||
    !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(backend.container_name ?? '') ||
    !/^[A-Za-z0-9][A-Za-z0-9_./-]{0,255}$/.test(backend.key ?? '') ||
    backend.key.includes('..') ||
    Object.keys(backend).length !== 3 ||
    variables.name !== source.prefix ||
    variables.subscription_id !== source.subscription_id ||
    variables.tenant_id !== source.tenant_id ||
    variables.deployer_client_id !== source.client_id ||
    !verifier ||
    variables.quorum_drain_verifier?.client_id !== verifier.client_id ||
    variables.quorum_host?.hub_name !== verifier.hub_name ||
    (variables.quorum_host?.partition_count ?? 4) !== verifier.partition_count ||
    limit(source.worker_digest) !== source.pool_settings.max_sessions ||
    source.worker_digest === digest ||
    !Number.isSafeInteger(limit(digest)) ||
    limit(digest) < 1 ||
    (quorum.copilot_egress ?? 'disabled') !== source.pool_settings.copilot_egress
  )
    throw new Error(
      'Expected the protected backend and configured worker pools with matching source',
    );
  quorum.active_worker_digest = digest;
  return { backend, variables, capacity: limit(digest) };
}

export async function restoreQuorumPool({
  env,
  source,
  target,
  retry,
  routes,
  beforeApply,
  preview = false,
  verifier,
  getAssertion,
  execute = run,
}) {
  const { backend, variables, capacity } = restoreInputs(
    env,
    source,
    target.worker_digest,
    verifier,
  );
  if (
    capacity !== target.pool_settings?.max_sessions ||
    target.pool_settings.copilot_egress !== source.pool_settings.copilot_egress
  )
    throw new Error('Expected the protected backend and configured worker pools');
  const cwd = await mkdtemp(path.join(tmpdir(), 'quorum-restore-'));
  async function terraform(...args) {
    const assertion = getAssertion
      ? await getAssertion()
      : (await readFile(env.AZURE_FEDERATED_TOKEN_FILE, 'utf8')).trim();
    if (!assertion) throw new Error('Expected a federated Terraform assertion');
    if (args[0] === 'apply') await beforeApply();
    const { stdout } = await execute('terraform', args, {
      cwd,
      timeout: 10 * 60 * 1000,
      maxBuffer: 32 * 1024 * 1024,
      env: {
        PATH: process.env.PATH,
        HOME: cwd,
        TF_IN_AUTOMATION: 'true',
        TF_INPUT: '0',
        ARM_USE_AZUREAD: 'true',
        ARM_USE_OIDC: 'true',
        ARM_USE_CLI: 'false',
        ARM_CLIENT_ID: source.client_id,
        ARM_TENANT_ID: source.tenant_id,
        ARM_SUBSCRIPTION_ID: source.subscription_id,
        ARM_OIDC_TOKEN: assertion,
      },
    });
    return stdout;
  }
  try {
    await copyAzureFoundation(cwd);
    await writeFile(path.join(cwd, 'restore.auto.tfvars.json'), JSON.stringify(variables), {
      mode: 0o600,
    });
    await terraform(
      'init',
      '-input=false',
      '-lockfile=readonly',
      ...Object.entries(backend).map(([key, value]) => '-backend-config=' + key + '=' + value),
    );
    await terraform('plan', '-input=false', '-out=restore.tfplan');
    const plan = JSON.parse(await terraform('show', '-json', 'restore.tfplan'));
    const switchRequired = checkRestorationPlan(plan, source, target, retry, routes);
    const drain = plan.output_changes?.quorum_drain;
    if (
      !equal(drain?.before, verifier) ||
      !equal(drain.after, verifier) ||
      unknown(drain.after_unknown)
    )
      throw new Error('Terraform drain verifier changed');
    if (preview) return switchRequired;
    if (switchRequired) await terraform('apply', '-input=false', 'restore.tfplan');
    const result = JSON.parse(await terraform('output', '-json', 'quorum_deployment'));
    if (!equal(result, target)) throw new Error('Restored Quorum deployment binding differs');
    const live = JSON.parse(await terraform('output', '-json', 'quorum_drain'));
    if (!equal(live, verifier)) throw new Error('Restored Quorum drain binding differs');
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}
