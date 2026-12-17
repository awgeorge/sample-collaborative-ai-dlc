import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { restoreQuorumPool, checkRestorationPlan } from '../restore-quorum-pool.mjs';
import { drainBinding, restoreEnvironment, restorePlan } from './helpers/quorum-restore.mjs';

const binding = (digest) => ({
  prefix: 'aidlctest',
  tenant_id: 'tenant',
  subscription_id: 'subscription',
  client_id: 'client',
  pool_origin:
    'https://aidlctestquorum' + digest.repeat(40) + '.fixture.region.azurecontainerapps.io',
  worker_digest: 'sha256:' + digest.repeat(64),
  pool_settings: { copilot_egress: 'business', max_sessions: 3, route_sha256: '1'.repeat(64) },
  sites: { 'azure-quorum': 'model', 'azure-api': 'controller' },
});
const source = binding('b');
const target = binding('a');
const routes = { 'azure-api': source.pool_origin, 'azure-quorum': source.pool_origin };

test('only a complete saved plan changing the two stopped routes is eligible', () => {
  const check = (plan, retry = false, live = routes) =>
    checkRestorationPlan(plan, source, target, retry, live);
  assert.equal(check(restorePlan(source, target)), true);
  const partial = restorePlan(source, target);
  const done = restorePlan(source, target, target);
  partial.resource_changes[0] = done.resource_changes[0];
  assert.throws(() => check(partial), /stopped/);
  assert.throws(() => check(partial, true), /Unverified restored route/);
  assert.equal(check(partial, true, { ...routes, 'azure-quorum': target.pool_origin }), true);
  assert.equal(
    check(done, true, { 'azure-api': target.pool_origin, 'azure-quorum': target.pool_origin }),
    false,
  );
  for (const mutate of [
    (plan) => {
      plan.complete = false;
    },
    (plan) => {
      plan.errored = true;
    },
    (plan) => {
      plan.resource_drift = [{}];
    },
    (plan) => {
      plan.output_changes.quorum_deployment.before = target;
    },
    (plan) => {
      plan.output_changes.quorum_deployment.after = source;
    },
    (plan) => {
      plan.resource_changes.pop();
    },
    (plan) => {
      plan.resource_changes.push({
        address: 'azurerm_role_assignment.extra',
        change: { actions: ['create'] },
      });
    },
    (plan) => {
      plan.resource_changes[0].previous_address = 'old';
    },
    (_, change) => {
      change.actions = ['delete', 'create'];
    },
    (_, change) => {
      change.after.enabled = true;
    },
    (_, change) => {
      change.before.enabled = true;
    },
    (_, change) => {
      change.after.app_settings.AZURE_QUORUM_ENABLED = 'true';
    },
    (_, change) => {
      change.after.app_settings.QUORUM_SESSION_SIGNING_KEY_ID = 'changed';
    },
    (_, change) => {
      change.after.app_settings.QUORUM_SESSION_POOL_ORIGIN = source.pool_origin;
    },
    (_, change) => {
      change.after_unknown.app_settings = true;
    },
    (_, change) => {
      change.after_unknown.identity = [{ identity_ids: true }];
    },
  ]) {
    const plan = restorePlan(source, target);
    mutate(plan, plan.resource_changes[0].change);
    assert.throws(() => check(plan), /Quorum|infrastructure|Terraform/);
  }
});

test('stages the locked modules and applies only the inspected plan with isolated credentials', async () => {
  const commands = [];
  const env = {
    ...restoreEnvironment(source, target),
    TF_CLI_ARGS: '-destroy',
    ARM_ACCESS_KEY: 'unsafe',
  };
  let directory;
  await restoreQuorumPool({
    source,
    target,
    env,
    verifier: drainBinding(source),
    routes,
    getAssertion: async () => 'fixture-assertion',
    beforeApply: async () => commands.push('reserve'),
    execute: async (name, args, options) => {
      assert.equal(name, 'terraform');
      directory = options.cwd;
      assert.equal(options.env.ARM_USE_CLI, 'false');
      assert.equal(options.env.ARM_OIDC_TOKEN, 'fixture-assertion');
      assert.equal(options.env.TF_CLI_ARGS, undefined);
      assert.equal(options.env.ARM_ACCESS_KEY, undefined);
      assert.ok(existsSync(path.join(directory, '.terraform.lock.hcl')));
      assert.ok(!existsSync(path.join(directory, 'ci_backend_override.tf')));
      const variables = JSON.parse(readFileSync(path.join(directory, 'restore.auto.tfvars.json')));
      assert.equal(variables.quorum.active_worker_digest, target.worker_digest);
      assert.equal(variables.quorum.additional_workers[source.worker_digest], 3);
      commands.push(args[0]);
      assert.doesNotMatch(args.join(' '), /fixture-assertion|-target|-auto-approve|-destroy/);
      if (args[0] === 'init') assert.ok(args.includes('-lockfile=readonly'));
      if (args[0] === 'plan') assert.ok(args.includes('-out=restore.tfplan'));
      if (args[0] === 'show') {
        assert.deepEqual(args, ['show', '-json', 'restore.tfplan']);
        return { stdout: JSON.stringify(restorePlan(source, target)) };
      }
      if (args[0] === 'apply') assert.deepEqual(args, ['apply', '-input=false', 'restore.tfplan']);
      if (args[2] === 'quorum_drain') return { stdout: JSON.stringify(drainBinding(source)) };
      return { stdout: JSON.stringify(target) };
    },
  });
  assert.deepEqual(commands, ['init', 'plan', 'show', 'reserve', 'apply', 'output', 'output']);
  assert.equal(existsSync(directory), false);
});

test('refuses substituted backends, unconfigured pools and stale version reservations', async () => {
  const env = restoreEnvironment(source, target);
  const commands = [];
  let directory;
  const options = {
    source,
    target,
    env,
    verifier: drainBinding(source),
    routes,
    getAssertion: async () => 'assertion',
    beforeApply: async () => {
      throw new Error('journal conflict');
    },
    execute: async (_, [command], { cwd }) => {
      directory = cwd;
      commands.push(command);
      return { stdout: JSON.stringify(restorePlan(source, target)) };
    },
  };
  for (const overrides of [
    ...[
      { quorum_host: { hub_name: 'OtherHub' } },
      { quorum_host: { hub_name: 'QuorumEditV1', partition_count: 2 } },
      { quorum_drain_verifier: { client_id: 'other' } },
    ].map((change) => ({
      QUORUM_RESTORE_TFVARS: JSON.stringify({
        ...JSON.parse(env.QUORUM_RESTORE_TFVARS),
        ...change,
      }),
    })),
    {
      QUORUM_RESTORE_BACKEND: JSON.stringify({
        ...JSON.parse(env.QUORUM_RESTORE_BACKEND),
        use_cli: true,
      }),
    },
    {
      QUORUM_RESTORE_TFVARS: JSON.stringify({
        ...JSON.parse(env.QUORUM_RESTORE_TFVARS),
        name: 'other',
      }),
    },
    {
      QUORUM_RESTORE_TFVARS: JSON.stringify({
        ...JSON.parse(env.QUORUM_RESTORE_TFVARS),
        quorum: { worker_digest: source.worker_digest },
      }),
    },
  ])
    await assert.rejects(
      restoreQuorumPool({ ...options, env: { ...env, ...overrides } }),
      /protected backend/,
    );
  assert.deepEqual(commands, []);
  await assert.rejects(restoreQuorumPool(options), /journal conflict/);
  assert.deepEqual(commands, ['init', 'plan', 'show']);
  assert.equal(existsSync(directory), false);
});
