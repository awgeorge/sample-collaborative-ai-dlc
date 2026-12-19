import assert from 'node:assert/strict';
import { createHash, createPublicKey } from 'node:crypto';
import { createInterface } from 'node:readline';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtemp, cp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { githubAttachmentHosts } from '../lambda/shared/tracker-attachments.js';
import { dashboardConfiguration } from '../frontend/package-azure.mjs';
import { azureYjsConfiguration } from '../lambda/yjs-server/azure-config.js';
import { intentHostConfiguration } from '../lambda/shared/platform/azure/intent-configuration.js';
import {
  azureApiConfiguration,
  azureIntentLaunchConfiguration,
  azureQuorumConfiguration,
  intentTaskHub,
} from '../lambda/azure-api/config.js';
import { createCopilotAuthorization } from '../lambda/shared/platform/copilot-authorization.js';
import { quorumModelConfiguration } from '../lambda/shared/platform/azure/quorum-configuration.js';

import { activationPins, settingsDigest } from './quorum-site-controls.mjs';
import { drainTarget } from './azure-release-identity.mjs';
import { checkBootstrapBinding } from './azure-bootstrap-database.mjs';
import { readDashboardApproval } from './azure-dashboard-smoke.mjs';
import { preflightAzure } from './azure-preflight.mjs';
import { addPreflightOutputs, copyAzureFoundation } from './azure-terraform.mjs';
import { deploymentSites, verifyDrainRoute } from './deploy-azure-functions.mjs';
import { intentFunctionTargets } from './package-azure-functions.mjs';
import { verifyIntentDrainTarget } from './quorum-drain.mjs';
import { verifyIntentBinding } from './publish-intent-release.mjs';
import { registryTarget, poolTarget } from './publish-quorum-release.mjs';
import { journalTarget, validatePoolSettings } from './quorum-release-journal.mjs';

function verifyCollaboration(plan, api) {
  const rules = plan.resource_changes
    .find(
      (resource) =>
        resource.type === 'azurerm_firewall_policy_rule_collection_group' &&
        resource.name === 'quorum',
    )
    .change.after.application_rule_collection.find((group) => group.action === 'Allow').rule;
  const destinations = (name) => rules.find((rule) => rule.name === name).destination_fqdns;
  const functions = ['login.microsoftonline.com', 'cdn.functions.azure.com'];
  assert.deepEqual(
    destinations('api').toSorted(),
    [...functions, 'api.github.com', ...githubAttachmentHosts].toSorted(),
  );
  assert.deepEqual(
    destinations('intent-controller').toSorted(),
    [...functions, 'api.github.com'].toSorted(),
  );
  for (const role of ['intent-gateway', 'intent-broker', 'documents'])
    assert.ok(!destinations(role).some((name) => name.includes('github')));
  for (const [name, value] of Object.entries(plan.output_changes.intent_deployment.after.dashboard))
    assert.equal(api[name], value);
  const container = plan.resource_changes.find(
    (resource) => resource.type === 'azurerm_container_app' && resource.name === 'documents',
  ).change.after.template[0].container[0];
  const env = Object.fromEntries(container.env.map(({ name, value }) => [name, value]));
  const { options, config, singleReplica } = azureYjsConfiguration(env);
  const dashboard = azureApiConfiguration(api);
  assert.equal(singleReplica, true);
  assert.equal(config.port, 1234);
  assert.equal(config.host, '0.0.0.0');
  assert.equal(container.readiness_probe[0].path, '/readyz');
  assert.equal(container.liveness_probe[0].path, '/livez');
  assert.equal(
    container.image,
    'aidlctestimages.azurecr.io/azure-yjs@sha256:' +
      createHash('sha256').update('documents').digest('hex'),
  );
  assert.deepEqual(options.identity, dashboard.identity);
  assert.deepEqual(options.blobs, dashboard.blobs);
  assert.deepEqual(options.binding, dashboard.binding);
  assert.deepEqual(options.collaboration, dashboard.collaboration);
  assert.deepEqual(options.collaboration, {
    vaultUrl: 'https://aidlctest-docs.vault.azure.net/',
    secret: { name: 'yjs-signing', version: '1234567890abcdef1234567890abcdef' },
  });
  assert.notEqual(options.managedIdentityClientId, dashboard.managedIdentityClientId);
  assert.equal(new URL(options.database.connectionString).username, 'aidlctest-yjs');
  assert.equal(
    options.database.connectionString.replace('-yjs@', '-control@'),
    dashboard.database.connectionString,
  );
  assert.equal(options.realtime, undefined);
  assert.deepEqual(dashboard.realtime, {
    endpoint: 'https://aidlctest-events.webpubsub.azure.com',
    hub: 'aidlc',
  });
  assert.ok(
    !Object.keys(env).some((name) =>
      /CONTROL|COPILOT|QUORUM|INTENT|GITHUB|Storage|ADVERTISE/.test(name),
    ),
  );
  const deployment = plan.output_changes.collaboration_deployment.after;
  const { frontend, entra_redirect, consent_redirect } = deployment;
  const { ingress } = dashboardConfiguration(deployment);
  assert.match(
    ingress,
    /location \^~ \/api\/agent-auth\/copilot\/ \{[^}]*proxy_pass https:\/\/aidlctest-broker\./,
  );
  assert.match(ingress, /location \^~ \/api\/ \{[^}]*proxy_pass https:\/\/aidlctest-api\./);
  assert.throws(() =>
    dashboardConfiguration({
      ...deployment,
      frontend: { ...frontend, VITE_CLIENT_SECRET: 'unexpected' },
    }),
  );
  assert.throws(() =>
    dashboardConfiguration({
      ...deployment,
      frontend: { ...frontend, VITE_YJS_SERVER_URL: 'ws://localhost' },
    }),
  );
  assert.throws(() =>
    dashboardConfiguration({
      ...deployment,
      routes: { ...deployment.routes, '/api/': deployment.routes['/api/agent-auth/copilot/'] },
    }),
  );
  assert.equal(frontend.VITE_API_BASE_URL, api.APPLICATION_ORIGIN + '/api');
  assert.equal(
    frontend.VITE_ENTRA_API_SCOPE,
    'api://' + api.ENTRA_API_AUDIENCE + '/' + api.ENTRA_API_SCOPE,
  );
  assert.equal(frontend.VITE_REALTIME_PROVIDER, 'azure-web-pubsub');
  assert.equal(entra_redirect, api.APPLICATION_ORIGIN + '/auth/callback');
  assert.equal(consent_redirect, api.APPLICATION_ORIGIN + '/auth/copilot/callback');
}

function verifyIntentPlan(plan, managed) {
  const binding = plan.output_changes.intent_deployment.after;
  const publisher = plan.output_changes.intent_worker_publication.after;
  assert.deepEqual(registryTarget(binding), registryTarget(publisher));
  assert.equal(binding.publisher_id, publisher.client_id);
  const template = plan.resource_changes.find(
    (r) => r.type === 'azurerm_resource_group_template_deployment' && r.name === 'intent',
  ).change.after;
  const pool = JSON.parse(template.template_content).resources[0];
  assert.equal(pool.name, new URL(binding.pool_origin).hostname.split('.')[0]);
  const key = JSON.parse(template.parameters_content).publicKey.value;
  assert.equal(
    createHash('sha256').update(key).digest('hex'),
    binding.pool_settings.public_key_sha256,
  );
  assert.equal(
    createPublicKey({ format: 'der', type: 'spki', key: Buffer.from(key, 'base64') })
      .asymmetricKeyDetails.namedCurve,
    'prime256v1',
  );
  const sites = deploymentSites(binding, intentFunctionTargets);
  const resources = plan.resource_changes.filter(
    (resource) =>
      resource.type === 'azurerm_function_app_flex_consumption' && resource.name === 'intent',
  );
  assert.equal(resources.length, managed ? sites.length : 0);
  if (managed) {
    verifyIntentDrainTarget(binding, plan.output_changes.intent_drain.after);
    for (const { target, id, identity } of sites) {
      const site = resources.find((resource) => resource.change.after.id === id).change.after;
      const settings = binding.settings[target];
      assert.deepEqual(site.app_settings, settings);
      assert.equal(site.storage_user_assigned_identity_id, identity);
      assert.equal(
        site.storage_container_endpoint,
        'https://' +
          settings.AzureWebJobsStorage__accountName +
          '.blob.core.windows.net/' +
          target.slice('azure-intent-'.length) +
          '-package',
      );
    }
  }
  for (const [role, hostname] of Object.entries(binding.hostnames)) {
    const settings = binding.settings['azure-intent-' + role];
    const flag = 'AZURE_INTENT_' + role.toUpperCase() + '_ENABLED';
    assert.equal(settings[flag], 'false');
    const config = intentHostConfiguration(
      { ...settings, [flag]: 'true', WEBSITE_DEFAULT_HOSTNAME: hostname },
      role.toUpperCase(),
    );
    assert.equal(config.clientId, settings.AzureWebJobsStorage__clientId);
    assert.equal(
      config.keyId,
      binding.settings['azure-intent-controller'].INTENT_SESSION_SIGNING_KEY_ID,
    );
  }
  const controller = binding.settings['azure-intent-controller'];
  assert.equal(controller.INTENT_SESSION_POOL_ORIGIN, binding.pool_origin);
  verifyIntentBinding(binding, {
    worker_digest: binding.worker_digest,
    runtime_version: controller.INTENT_RUNTIME_VERSION,
  });
  assert.equal(
    controller.AzureFunctionsJobHost__extensions__durableTask__storageProvider__partitionCount,
    managed ? '6' : undefined,
  );
  assert.deepEqual(intentTaskHub(controller), { name: 'IntentRunV1', account: 'aidlctestijobs' });
}

function verifyQuorumPlan(plan) {
  const binding = plan.output_changes.quorum_deployment.after;
  const publisher = plan.output_changes.quorum_worker_publication.after;
  assert.deepEqual(registryTarget(publisher), registryTarget(binding));
  journalTarget(binding);
  const verifier = drainTarget(binding, plan.output_changes.quorum_drain.after);
  assert.notEqual(verifier.client_id, publisher.client_id);
  validatePoolSettings(binding.pool_settings);
  const pins = activationPins(binding, verifier, plan.output_changes.quorum_activation.after);
  const sites = deploymentSites(binding);
  for (const { id, identity, target } of sites) {
    const site = plan.resource_changes.find(
      (resource) =>
        resource.type === 'azurerm_function_app_flex_consumption' &&
        resource.change.after.id === id,
    );
    assert.equal(site.change.after.storage_user_assigned_identity_id, identity);
    assert.equal(pins.sites[target].hostname, site.change.after.default_hostname);
    assert.equal(
      pins.sites[target].settings_sha256,
      settingsDigest(site.change.after.app_settings),
    );
  }
  const deployment = plan.resource_changes.find(
    (resource) =>
      resource.type === 'azurerm_resource_group_template_deployment' &&
      resource.name === 'quorum' &&
      resource.index === binding.worker_digest,
  ).change.after;
  const { publicKey, registry } = JSON.parse(deployment.parameters_content);
  const pool = JSON.parse(deployment.template_content).resources[0];
  assert.equal(registry.value, publisher.login_server);
  assert.equal(
    pool.properties.scaleConfiguration.maxConcurrentSessions,
    binding.pool_settings.max_sessions,
  );
  assert.equal(poolTarget(binding, binding.worker_digest).split('/').at(-1), pool.name);
  assert.ok(
    pool.properties.customContainerTemplate.containers[0].image.includes(
      '/quorum-worker@' + binding.worker_digest,
    ),
  );
  assert.equal(
    createHash('sha256').update(publicKey.value).digest('hex'),
    binding.pool_settings.public_key_sha256,
  );
  const key = createPublicKey({
    key: Buffer.from(publicKey.value, 'base64'),
    type: 'spki',
    format: 'der',
  });
  assert.equal(key.asymmetricKeyDetails.namedCurve, 'prime256v1');
  const settings = (index) =>
    plan.resource_changes.find(
      (resource) =>
        resource.type === 'azurerm_function_app_flex_consumption' &&
        resource.name === 'applications' &&
        resource.index === index,
    ).change.after.app_settings;
  const controller = settings('api');
  const consent = settings('broker');
  for (const [name, value] of Object.entries(plan.output_changes.quorum_controller_settings.after))
    assert.equal(controller[name], value, name);
  for (const [name, value] of Object.entries(plan.output_changes.quorum_consent_settings.after))
    assert.equal(consent[name], value, name);
  const configuration = azureApiConfiguration(controller);
  assert.equal(configuration.managedIdentityClientId, controller.AzureWebJobsStorage__clientId);
  assert.equal(consent.AZURE_BROKER_CLIENT_ID, consent.AzureWebJobsStorage__clientId);
  assert.notEqual(consent.AZURE_KEY_VAULT_URL, consent.AZURE_COPILOT_TOKEN_VAULT_URL);
  assert.equal(new URL(consent.COPILOT_OAUTH_REDIRECT_URI).origin, controller.APPLICATION_ORIGIN);
  createCopilotAuthorization({
    clientId: consent.COPILOT_OAUTH_CLIENT_ID,
    clientSecretReference: {
      name: consent.COPILOT_OAUTH_SECRET_NAME,
      version: consent.COPILOT_OAUTH_SECRET_VERSION,
    },
    redirectUri: consent.COPILOT_OAUTH_REDIRECT_URI,
    repository: {},
    secrets: {},
    tokenSecrets: {},
  });
  const host = plan.resource_changes.find(
    (resource) =>
      resource.type === 'azurerm_function_app_flex_consumption' && resource.name === 'quorum',
  ).change.after;
  assert.deepEqual(azureApiConfiguration(host.app_settings).binding, configuration.binding);
  assert.equal(azureQuorumConfiguration(controller), undefined);
  verifyDrainRoute('azure-api', controller, verifier, [binding.pool_origin]);
  verifyDrainRoute('azure-quorum', host.app_settings, verifier, [binding.pool_origin]);
  assert.equal(host.app_settings.AZURE_QUORUM_ENABLED, 'false');
  // Exercise both parsers on copies of the mocked settings. There is no
  // Functions registration, network client or enabled deployment here.
  const api = azureQuorumConfiguration({ ...controller, AZURE_QUORUM_ENABLED: 'true' });
  const model = quorumModelConfiguration(
    {
      ...host.app_settings,
      AZURE_QUORUM_ENABLED: 'true',
      QUORUM_MODEL_ORIGIN: 'https://' + host.default_hostname,
    },
    {
      name: host.app_settings.QUORUM_HUB_NAME,
      account: host.app_settings.QUORUM_STORAGE_ACCOUNT,
    },
  );
  assert.ok(model.session);
  assert.equal(model.taskHub.name, verifier.hub_name);
  assert.equal(model.taskHub.account, verifier.storage_account);
  assert.deepEqual(
    api,
    model,
    'Controller and private Quorum host must resolve the same dispatch route',
  );
}

// Round-trip the dashboard deployment through the same offline path used
// for operator files, using the provider already installed by this test.
async function verifyPreflight(vars, cwd) {
  const file = path.join(cwd, 'reviewed.tfvars.json');
  const options = {
    providers: path.join(cwd, '.terraform/providers'),
    env: {
      AZURE_SUBSCRIPTION_ID: vars.subscription_id,
      AZURE_TENANT_ID: vars.tenant_id,
      AZURE_CLIENT_ID: vars.deployer_client_id,
      INTENT_APPROVED_SHA256: vars.intent_dashboard.release_sha256,
    },
  };
  async function preflight(change = {}) {
    await writeFile(file, JSON.stringify({ ...vars, ...change }));
    return preflightAzure(['foundation', '--file', file], options);
  }
  const receipt = await preflight();
  assert.equal(receipt.mockPlan, true);
  assert.equal(receipt.cloudQualified, false);
  await assert.rejects(preflight({ typo: true }), /Unknown Terraform input/);
  await assert.rejects(
    preflight({ intent_host: { ...vars.intent_host, partiton_count: 8 } }),
    /converted.*intent_host/,
  );
  await assert.rejects(preflight({ address_space: '10.240.0.1/20' }), /address_space/);
  await assert.rejects(
    preflight({ backup_retention_days: '14' }),
    /converted.*backup_retention_days/,
  );
  console.log('Offline deployment configuration verified.');
}

const source = fileURLToPath(new URL('../infra/azure/', import.meta.url));
const temporary = await mkdtemp(path.join(tmpdir(), 'aidlc-azure-validate-'));
const run = (args, onEvent) =>
  new Promise((resolve, reject) => {
    const child = spawn('terraform', [`-chdir=${temporary}`, ...args], {
      stdio: onEvent ? ['ignore', 'pipe', 'inherit'] : 'inherit',
      shell: false,
    });
    if (onEvent) {
      const lines = createInterface({ input: child.stdout });
      lines.on('line', (line) => {
        try {
          onEvent(JSON.parse(line));
        } catch (error) {
          reject(error);
        }
      });
    }
    child.once('error', reject);
    child.once('close', (code) =>
      code === 0 ? resolve() : reject(new Error(`Terraform validation exited with ${code}`)),
    );
  });
try {
  await copyAzureFoundation(temporary);
  await addPreflightOutputs(temporary);
  await cp(path.join(source, 'tests'), path.join(temporary, 'tests'), { recursive: true });
  await writeFile(
    path.join(temporary, 'ci_backend_override.tf'),
    'terraform {\n  backend "local" {}\n}\n',
  );
  await run(['init', '-input=false', '-lockfile=readonly', '-no-color']);
  await run(['validate', '-no-color']);
  let hostPlan, intentPlan, managedPlan, dashboardPlan;
  await run(
    [
      'test',
      '-filter=tests/foundation.tftest.hcl',
      '-filter=tests/intent.tftest.hcl',
      '-json',
      '-verbose',
    ],
    (event) => {
      if (event.test_plan) {
        if (event['@testrun'] === 'quorum_private_host') hostPlan = event.test_plan;
        if (event['@testrun'] === 'managed_intent_release') managedPlan = event.test_plan;
        if (event['@testrun'] === 'dashboard_intent_release') dashboardPlan = event.test_plan;
        if (event['@testrun'] === 'intent_private_release') intentPlan = event.test_plan;
      } else {
        console.log(event['@message']);
        if (event.diagnostic?.detail) console.error(event.diagnostic.detail);
      }
    },
  );
  assert.ok(hostPlan, 'Missing mocked Quorum host plan');
  verifyQuorumPlan(hostPlan);
  assert.ok(intentPlan, 'Missing mocked intent deployment');
  verifyIntentPlan(intentPlan, false);
  assert.ok(managedPlan, 'Missing managed intent deployment');
  verifyIntentPlan(managedPlan, true);
  const bootstrap = checkBootstrapBinding(managedPlan.output_changes.platform_bootstrap.after);
  assert.equal(bootstrap.principals['intent-drain'], '99999999-8888-0000-0000-000000000002');
  assert.equal(bootstrap.principals['intent-controller'], '99999999-0000-0000-0000-000000000005');
  const assignment = managedPlan.resource_changes.find(
    (resource) => resource.type === 'azurerm_role_assignment' && resource.name === 'catalog_seed',
  ).change.after;
  assert.equal(assignment.principal_id, bootstrap.publisher.object_id);
  const prefix = createHash('sha256')
    .update(JSON.stringify(['platform-catalog', 'immutable-objects']))
    .digest('hex');
  assert.equal(
    assignment.condition,
    `(@Resource[Microsoft.Storage/storageAccounts/blobServices/containers/blobs:path] StringLike '${prefix}/*')`,
  );
  assert.ok(dashboardPlan, 'Missing dashboard deployment');
  verifyIntentPlan(dashboardPlan, true);
  const api = dashboardPlan.resource_changes.find(
    (resource) =>
      resource.type === 'azurerm_function_app_flex_consumption' &&
      resource.name === 'applications' &&
      resource.index === 'api',
  ).change.after.app_settings;
  verifyCollaboration(dashboardPlan, api);
  await verifyPreflight(dashboardPlan.output_changes.preflight_inputs.after, temporary);
  if (process.argv.includes('--build-dashboard')) {
    const file = path.join(temporary, 'dashboard.json');
    await writeFile(
      file,
      JSON.stringify(dashboardPlan.output_changes.collaboration_deployment.after),
    );
    execFileSync(
      process.execPath,
      [
        fileURLToPath(new URL('../frontend/package-azure.mjs', import.meta.url)),
        file,
        path.join(temporary, 'dashboard'),
      ],
      { stdio: 'inherit' },
    );
    const output = path.join(temporary, 'dashboard');
    const receipt = path.join(output, 'smoke.json');
    const bytes = await readFile(receipt);
    const smoke = JSON.parse(bytes);
    const approved = await readDashboardApproval(receipt, {
      AZURE_SMOKE_DASHBOARD_SHA256: createHash('sha256').update(bytes).digest('hex'),
      AZURE_TENANT_ID: api.ENTRA_TENANT_ID,
      INTENT_APPROVED_SHA256: api.INTENT_RELEASE_SHA256,
    });
    assert.deepEqual(approved.assets, smoke.assets);
    assert.deepEqual(smoke.binding, dashboardPlan.output_changes.collaboration_deployment.after);
    const names = Object.keys(smoke.assets);
    assert.ok(names.includes('index.html'));
    for (const extension of ['js', 'css'])
      assert.ok(names.some((name) => name.endsWith('.' + extension)));
    for (const name of names) {
      const asset = await readFile(path.join(output, 'site', name));
      assert.equal(smoke.assets[name], createHash('sha256').update(asset).digest('hex'));
    }
  }
  const launch = azureIntentLaunchConfiguration(api, {
    getToken: () => assert.fail('Unexpected live authentication'),
  });
  assert.equal(launch.model, 'pinned-v1');
  assert.equal(
    launch.releaseSha256,
    createHash('sha256').update('dashboard-release').digest('hex'),
  );
  assert.equal(launch.github[0].issueReaderInstallationId, 42);
  assert.equal(launch.github[0].checks, 'typescript-v1');
  assert.equal(launch.github[1].checks, 'typescript-npm-v1');
  assert.ok(launch.issues);

  console.log('Private intent, dashboard, document and event settings verified.');
  console.log('Quorum host, controller and consent settings verified.');
} finally {
  await rm(temporary, { recursive: true, force: true });
}
