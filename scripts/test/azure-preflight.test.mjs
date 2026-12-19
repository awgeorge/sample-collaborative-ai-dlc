import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { filesFromCompatibilityFixture } from '../../lambda/shared/aidlc-compatibility.js';
import { buildReleaseBundle } from '../../lambda/shared/aidlc-release.js';
import { bootstrapAzure } from '../azure-bootstrap.mjs';
import { smokeAzure } from '../azure-smoke.mjs';
import { preflightAzure } from '../azure-preflight.mjs';
import { mockAzureFoundation } from '../azure-terraform.mjs';
import { intentFunctionTargets } from '../package-azure-functions.mjs';
import { bootstrapFixture } from './helpers/azure-bootstrap.mjs';
import { group, subscription } from './helpers/azure-functions-deployment.mjs';
import {
  fixtureImage,
  fixturePackages,
  hash,
  revision,
  temporaryRelease,
} from './helpers/quorum-release.mjs';

const identity = (binding) => ({
  AZURE_SUBSCRIPTION_ID: binding.subscription_id,
  AZURE_TENANT_ID: binding.tenant_id,
  AZURE_CLIENT_ID: binding.client_id,
});

test('schema uses only the reviewed preview and admin identity, without a token or apply mode', async (t) => {
  const { binding, args, save } = bootstrapFixture(t.after.bind(t));
  const { sha256 } = await bootstrapAzure(args);
  const env = {
    ...identity(binding),
    AZURE_CLIENT_ID: binding.admin.client_id,
    AZURE_BOOTSTRAP_APPROVED_SHA256: sha256,
  };
  assert.deepEqual(await preflightAzure(args, { env }), {
    stage: 'schema',
    sha256,
    offline: true,
    applied: false,
    cloudQualified: false,
  });
  await assert.rejects(preflightAzure([...args, '--apply'], { env }), /azure:preflight/);
  env.AZURE_CLIENT_ID = binding.publisher.client_id;
  await assert.rejects(preflightAzure(args, { env }), /AZURE_CLIENT_ID/);
  env.AZURE_CLIENT_ID = binding.admin.client_id;
  delete binding.principals['intent-drain'];
  save();
  await assert.rejects(preflightAzure(args, { env }), /AZURE_BOOTSTRAP_APPROVED_SHA256/);
});

test('seed checks the publisher and exact reviewed bundle bytes', async (t) => {
  const { binding, args, bundleFile } = bootstrapFixture(t.after.bind(t));
  const profileId = 'current-stable';
  const fixture = JSON.parse(
    readFileSync(
      new URL(
        '../../lambda/shared/test/fixtures/aidlc-compatibility/current-stable.json',
        import.meta.url,
      ),
    ),
  );
  const bytes = JSON.stringify(
    buildReleaseBundle({ profileId, files: filesFromCompatibilityFixture({ profileId, fixture }) }),
  );
  writeFileSync(bundleFile, bytes);
  const seed = ['seed', ...args.slice(1), '--file', bundleFile];
  const { sha256 } = await bootstrapAzure(seed);
  const env = {
    ...identity(binding),
    AZURE_CLIENT_ID: binding.admin.client_id,
    AZURE_BOOTSTRAP_APPROVED_SHA256: sha256,
  };
  await assert.rejects(preflightAzure(seed, { env }), /AZURE_CLIENT_ID/);
  env.AZURE_CLIENT_ID = binding.publisher.client_id;
  assert.equal((await preflightAzure(seed, { env })).sha256, sha256);
  let calls = 0;
  const authenticate = () => {
    calls++;
    throw new Error('private credential detail');
  };
  const smoke = (...flags) => smokeAzure([...seed, ...flags], { env, authenticate });
  await assert.rejects(smoke(), /Requires explicit --live/);
  await assert.rejects(smoke('--live', '--apply'), /Requires explicit --live/);
  assert.equal(calls, 0);
  await assert.rejects(smoke('--live'), {
    message: 'Azure smoke check failed at publisher identity',
  });
  assert.equal(calls, 1);
  writeFileSync(bundleFile, bytes + '\n');
  await assert.rejects(preflightAzure(seed, { env }), /AZURE_BOOTSTRAP_APPROVED_SHA256/);
  await assert.rejects(smoke('--live'), /seed approval/);
  assert.equal(calls, 1);
});

function candidate(t, name) {
  const directory = temporaryRelease(t);
  const intent = name === 'intent';
  const catalog = readFileSync(
    new URL('../../lambda/shared/platform/intent-npm-approval.json', import.meta.url),
  );
  const runtimeVersion = hash('runtime');
  const npmApproval = hash(catalog);
  const { manifest, layer } = fixtureImage(
    directory,
    intent ? { runtimeVersion, npmApproval } : {},
  );
  const release = {
    ...(intent
      ? {
          kind: 'intent',
          version: 2,
          runtime_version: runtimeVersion,
          npm_approval_sha256: npmApproval,
        }
      : { version: 1 }),
    revision,
    worker_digest: manifest.digest,
    functions: fixturePackages(directory, intent ? intentFunctionTargets : undefined),
  };
  const bytes = JSON.stringify(release);
  if (intent) writeFileSync(join(directory, 'npm-approval.json'), catalog);
  writeFileSync(join(directory, 'release.json'), bytes);
  const binding = {
    ...(intent && { kind: 'intent-worker' }),
    prefix: 'aidlctest',
    subscription_id: subscription,
    tenant_id: '22222222-2222-2222-2222-222222222222',
    client_id: '33333333-3333-3333-3333-333333333333',
    login_server: 'aidlctestimages.azurecr.io',
    registry_id: group + '/providers/Microsoft.ContainerRegistry/registries/aidlctestimages',
  };
  const prefix = name.toUpperCase();
  const env = {
    ...identity(binding),
    [prefix + '_RELEASES_ENABLED']: 'true',
    [prefix + '_RELEASE_BINDING']: JSON.stringify(binding),
    [prefix + '_APPROVED_SHA256']: hash(bytes),
    ...(intent && { INTENT_APPROVED_NPM_SHA256: npmApproval }),
  };
  return { env, args: [name, 'worker', directory], layer };
}

for (const name of ['intent', 'quorum']) {
  test(
    name +
      ' preflight checks the actual OCI and ZIP candidate against checkout, approvals and publisher',
    async (t) => {
      const { env, args, layer } = candidate(t, name);
      const prefix = name.toUpperCase();
      const run = (overrides = {}) =>
        preflightAzure(args, { env: { ...env, ...overrides }, head: () => revision });
      assert.deepEqual(await run(), {
        name,
        stage: 'worker',
        revision,
        sha256: env[prefix + '_APPROVED_SHA256'],
        candidateChecked: true,
        offline: true,
        applied: false,
        cloudQualified: false,
      });
      await assert.rejects(run({ [prefix + '_RELEASES_ENABLED']: 'TRUE' }), /RELEASES_ENABLED/);
      await assert.rejects(
        run({ [prefix + '_CANDIDATE_REVISION']: 'b'.repeat(40) }),
        /CANDIDATE_REVISION/,
      );
      await assert.rejects(run({ AZURE_CLIENT_ID: env.AZURE_TENANT_ID }), /AZURE_CLIENT_ID/);
      await assert.rejects(run({ AZURE_KUBERNETES_TOKEN_PROXY: 'true' }), /workload identity/);
      await assert.rejects(
        run({ [prefix + '_APPROVED_SHA256']: hash('wrong') }),
        /candidate files/,
      );
      if (name === 'intent')
        await assert.rejects(run({ INTENT_APPROVED_NPM_SHA256: hash('wrong') }), /approvals/);
      const bytes = readFileSync(layer);
      writeFileSync(layer, 'changed');
      await assert.rejects(run(), /candidate files/);
      writeFileSync(layer, bytes);
      writeFileSync(
        join(
          args[2],
          name === 'intent' ? 'azure-intent-gateway' : 'azure-api',
          'released-package.zip',
        ),
        'changed',
      );
      await assert.rejects(run(), /candidate files/);
    },
  );
}

test('stage-specific omissions are reported together and unsupported dispatches fail closed', async () => {
  await assert.rejects(
    preflightAzure(['quorum', 'readiness', 'candidate'], { env: {} }),
    /QUORUM_DRAIN_BINDING.*QUORUM_RESTORE_BACKEND.*QUORUM_RESTORE_TFVARS/,
  );
  await assert.rejects(
    preflightAzure(['intent', 'rollback', 'candidate'], { env: {} }),
    /INTENT_JOURNAL_ANCHOR.*INTENT_SOURCE_BINDING/,
  );
  for (const args of [
    ['intent', 'drain', 'unused'],
    ['quorum', 'worker'],
    ['intent', 'prepare'],
    ['quorum', 'activate', 'dir'],
    ['seed', '--binding', 'x', '--apply'],
  ])
    await assert.rejects(preflightAzure(args, { env: {} }), /azure:preflight/);
});

test('CLI returns failure without echoing malformed JSON, paths or protected values', (t) => {
  const { env, args } = candidate(t, 'intent');
  const marker = 'private-input-must-be-redacted';
  const result = spawnSync(
    process.execPath,
    ['scripts/azure-preflight.mjs', ...args.slice(0, 2), marker],
    {
      encoding: 'utf8',
      env: { ...env, INTENT_RELEASE_BINDING: marker, AZURE_CLIENT_ID: marker },
    },
  );
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /INTENT_RELEASE_BINDING/);
  assert.doesNotMatch(result.stderr, new RegExp(marker));
});

test('foundation binds the deployer and approved dashboard before invoking Terraform', async (t) => {
  const { binding, bundleFile } = bootstrapFixture(t.after.bind(t));
  const env = { ...identity(binding), AZURE_CLIENT_ID: binding.admin.client_id };
  writeFileSync(
    bundleFile,
    JSON.stringify({
      subscription_id: binding.subscription_id,
      tenant_id: binding.tenant_id,
      deployer_client_id: binding.publisher.client_id,
      intent_dashboard: { release_sha256: hash('release') },
    }),
  );
  const run = () => preflightAzure(['foundation', '--file', bundleFile], { env });
  await assert.rejects(run(), /AZURE_CLIENT_ID/);
  env.AZURE_CLIENT_ID = binding.publisher.client_id;
  await assert.rejects(run(), /INTENT_APPROVED_SHA256/);
  env.INTENT_APPROVED_SHA256 = hash('stale');
  await assert.rejects(run(), /INTENT_APPROVED_SHA256/);
});

test('foundation runs only an isolated mock plan and redacts Terraform failures before cleanup', async () => {
  const value = { name: 'privatevalue' };
  const bytes = Buffer.from(JSON.stringify(value));
  let directory;
  const commands = [];
  const result = await mockAzureFoundation(
    { value, bytes },
    '/fixture/providers',
    async (program, args, { env, cwd }) => {
      directory = cwd;
      commands.push(args[0]);
      assert.equal(program, 'terraform');
      assert.deepEqual(Object.keys(env).toSorted(), [
        'CHECKPOINT_DISABLE',
        'HOME',
        'PATH',
        'TF_INPUT',
        'TF_IN_AUTOMATION',
      ]);
      assert.equal(env.HOME, cwd);
      assert.match(readFileSync(join(cwd, 'preflight_override.tf'), 'utf8'), /backend "local"/);
      const testFile = readFileSync(join(cwd, 'preflight.tftest.hcl'), 'utf8');
      assert.match(testFile, /mock_provider "azurerm"/);
      assert.match(testFile, /command = plan/);
      assert.doesNotMatch(testFile, /apply/);
      assert.doesNotMatch(readFileSync(join(cwd, 'preflight.tf'), 'utf8'), /privatevalue/);
      const file = join(cwd, 'inputs.tfvars.json');
      assert.equal(statSync(file).mode & 0o777, 0o600);
      assert.deepEqual(readFileSync(file), bytes);
      if (args[0] === 'init') {
        assert.ok(args.includes('-lockfile=readonly'));
        assert.ok(args.includes('-plugin-dir=/fixture/providers'));
        return;
      }
      assert.ok(args.includes('-filter=preflight.tftest.hcl'));
      assert.ok(args.includes('-var-file=inputs.tfvars.json'));
      const values = [
        { traversal: 'var.name', statement: value.name },
        { traversal: 'var.privatevalue' },
      ];
      throw Object.assign(new Error(value.name), {
        stdout: JSON.stringify({ diagnostic: { snippet: { values } } }),
      });
    },
  );
  assert.deepEqual(commands, ['init', 'test']);
  assert.deepEqual(result, { invalid: 'Check Terraform inputs: name' });
  assert.equal(existsSync(directory), false);
});
