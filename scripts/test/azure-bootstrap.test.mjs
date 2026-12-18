import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { bootstrapAzure } from '../azure-bootstrap.mjs';
import { bindPrincipals, operatorDatabase } from '../azure-bootstrap-database.mjs';
import { bootstrapFixture, principalFixture } from './helpers/azure-bootstrap.mjs';

test('hosted preview is offline and binds exact migrations, guards, grants and identities before authentication', async (t) => {
  const { args, binding, save } = bootstrapFixture(t.after.bind(t));
  let calls = 0;
  const options = {
    env: {},
    authenticate() {
      calls++;
      throw new Error('authenticated');
    },
  };
  const plan = await bootstrapAzure(args, options);
  assert.equal(plan.applied, false);
  assert.equal(plan.guards.length, 2);
  assert.match(plan.schema.sha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(await bootstrapAzure(args, options), plan);
  const apply = () => bootstrapAzure([...args, '--apply'], options);
  await assert.rejects(apply(), /Unapproved/);
  options.env.AZURE_BOOTSTRAP_APPROVED_SHA256 = plan.sha256;
  binding.principals.control = randomUUID();
  save();
  await assert.rejects(apply(), /Unapproved/);
  delete binding.principals['quorum-drain'];
  save();
  assert.equal((await bootstrapAzure(args, options)).guards.length, 1);
  for (const change of [
    { prefix: 'other/endpoint' },
    { database: 'alternate' },
    { admin: { ...binding.admin, name: 'user@host' } },
    { publisher: { ...binding.publisher, object_id: binding.principals.broker } },
    { principals: { ...binding.principals, other: randomUUID() } },
    { principals: { ...binding.principals, broker: undefined } },
  ]) {
    const old = { ...binding };
    Object.assign(binding, change);
    save();
    await assert.rejects(bootstrapAzure(args, options));
    for (const key in change) delete binding[key];
    Object.assign(binding, old);
  }
  assert.equal(calls, 0);
});

test('schema apply requires its own federated identity and verified TLS for the bound deployment', async (t) => {
  const { args, binding } = bootstrapFixture(t.after.bind(t));
  const { sha256 } = await bootstrapAzure(args);
  const env = {
    AZURE_BOOTSTRAP_APPROVED_SHA256: sha256,
    AZURE_TENANT_ID: binding.tenant_id,
    AZURE_SUBSCRIPTION_ID: binding.subscription_id,
    AZURE_CLIENT_ID: binding.publisher.client_id,
    AZURE_FEDERATED_TOKEN_FILE: 'fixture',
  };
  await assert.rejects(bootstrapAzure([...args, '--apply'], { env }), /workload identity/);
  env.AZURE_CLIENT_ID = binding.admin.client_id;
  delete env.AZURE_FEDERATED_TOKEN_FILE;
  await assert.rejects(bootstrapAzure([...args, '--apply'], { env }), /workload identity/);
  const pool = operatorDatabase(
    binding,
    {
      getToken(scope) {
        assert.equal(scope, 'https://ossrdbms-aad.database.windows.net/.default');
        return { token: 'fixture' };
      },
    },
    binding.admin.name,
    'aidlc',
  );
  try {
    assert.equal(pool.options.user, binding.admin.name);
    assert.equal(pool.options.host, binding.prefix + '-postgres.postgres.database.azure.com');
    assert.equal(pool.options.database, 'aidlc');
    assert.equal(pool.options.ssl.rejectUnauthorized, true);
    assert.equal(await pool.options.password(), 'fixture');
  } finally {
    await pool.end();
  }
});

test('role bootstrap reconciles existing mappings and refuses a different tenant, owner, object or elevated login', async (t) => {
  const { binding } = bootstrapFixture(t.after.bind(t));
  const { pool, mappings, calls } = principalFixture(binding);
  await bindPrincipals(pool, binding);
  const count = mappings.length;
  assert.equal(count, Object.keys(binding.principals).length + 2);
  await bindPrincipals(pool, binding);
  assert.equal(mappings.length, count);
  for (const change of [
    { name: 'other' },
    { oid: randomUUID() },
    { tenant: randomUUID() },
    { admin: 1 },
    { kind: 'group' },
    { actor: 'other' },
  ]) {
    const before = mappings[1];
    mappings[1] = { ...before, ...change };
    await assert.rejects(bindPrincipals(pool, binding), /mapping/);
    assert.equal(calls.at(-1), 'ROLLBACK');
    mappings[1] = before;
  }
  mappings[0].admin = 0;
  await assert.rejects(bindPrincipals(pool, binding), /mapping/);
});

test('the CLI keeps a failed approval offline and omits binding details from errors', (t) => {
  const { args, binding } = bootstrapFixture(t.after.bind(t));
  const script = fileURLToPath(new URL('../azure-bootstrap.mjs', import.meta.url));
  const invoke = (...extra) =>
    spawnSync(process.execPath, [script, ...args, ...extra], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH },
    });
  const preview = invoke();
  assert.equal(preview.status, 0);
  assert.equal(JSON.parse(preview.stdout).applied, false);
  const rejected = invoke('--apply');
  assert.equal(rejected.status, 1);
  assert.equal(rejected.stdout, '');
  assert.match(rejected.stderr, /not confirmed/);
  assert.ok(!rejected.stderr.includes(binding.prefix));
  assert.ok(!rejected.stderr.includes(binding.admin.object_id));
});
