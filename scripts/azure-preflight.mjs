import { workerNetworkProfile } from './azure-release-registry.mjs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { readDashboardApproval } from './azure-dashboard-smoke.mjs';
import { releaseSmokeState } from './azure-release-smoke.mjs';
import { preflightQuorumDeployment, quorumTransitions } from './quorum-lifecycle.mjs';
import { approvedBootstrapIdentity, planAzureBootstrap } from './azure-bootstrap.mjs';
import { intentGitHubConfiguration } from '../lambda/shared/platform/azure/intent-github.js';
import { mockAzureFoundation } from './azure-terraform.mjs';
import { readPlatformJsonFile } from './platform-json.mjs';
import { verifyReleaseIdentity } from './azure-release-identity.mjs';
import {
  intentMaintenance,
  intentStages,
  preflightIntentRelease,
} from './publish-intent-release.mjs';
import {
  historicalStage,
  preflightQuorumRelease,
  publicationStages,
} from './publish-quorum-release.mjs';

const usage = `npm run azure:preflight -- foundation --file reviewed.tfvars.json
npm run azure:preflight -- schema --binding target.json
npm run azure:preflight -- seed --binding target.json --file bundle.json
npm run azure:preflight -- dashboard --binding smoke.json
npm run azure:preflight -- intent <${intentStages.join('|')}|smoke-stopped|smoke-active|smoke-isolation> [candidate-directory]
npm run azure:preflight -- quorum <${[...publicationStages, ...quorumTransitions].join('|')}|smoke-stopped|smoke-active|smoke-isolation> [candidate-directory]
Use the stage's approved environment settings. Omit the directory for intent drain and quorum deactivate.
Offline checks only. No authentication, publication or cloud readiness verification.`;

// Only fixed labels may reach the terminal. JSON, SDK and filesystem
// errors can contain protected settings, command arguments or file paths.
class PreflightError extends Error {}
async function check(label, work) {
  try {
    return await work();
  } catch {
    throw new PreflightError(label);
  }
}

function requireSettings(env, names) {
  const missing = ['AZURE_TENANT_ID', 'AZURE_SUBSCRIPTION_ID', 'AZURE_CLIENT_ID', ...names].filter(
    (name) => !env[name]?.trim(),
  );
  if (missing.length) throw new PreflightError('Missing settings: ' + missing.join(', '));
}

const checkIdentity = (binding, env) =>
  check(
    'Check AZURE_TENANT_ID, AZURE_SUBSCRIPTION_ID, AZURE_CLIENT_ID and workload identity settings',
    () => verifyReleaseIdentity(binding, env),
  );

// Terraform object conversion can drop unknown fields or coerce strings
// to numbers and booleans. Permit defaults only for omitted properties.
function preserved(input, resolved) {
  if (!input || typeof input !== 'object') return input === resolved;
  if (!resolved || typeof resolved !== 'object' || Array.isArray(input) !== Array.isArray(resolved))
    return false;
  return Object.keys(input).every(
    (key) => Object.hasOwn(resolved, key) && preserved(input[key], resolved[key]),
  );
}

async function foundation(file, env, providers) {
  requireSettings(env, []);
  const source = await check('Supply a reviewed Terraform JSON variables file', () =>
    readPlatformJsonFile(file, {
      code: 'INVALID_TFVARS',
      kind: 'Terraform variables',
      maxBytes: 1024 * 1024,
    }),
  );
  const vars = source.value;
  if (!vars || typeof vars !== 'object' || Array.isArray(vars))
    throw new PreflightError('Expected a Terraform variables object');
  await checkIdentity({ ...vars, client_id: vars.deployer_client_id }, env);
  if (
    vars.intent_dashboard &&
    (!/^[a-f0-9]{64}$/.test(env.INTENT_APPROVED_SHA256) ||
      vars.intent_dashboard.release_sha256 !== env.INTENT_APPROVED_SHA256)
  )
    throw new PreflightError(
      'Check intent_dashboard.release_sha256 against INTENT_APPROVED_SHA256',
    );
  const { inputs, github, invalid } = await check(
    'Terraform mock plan failed. Check variables and the locked local AzureRM provider',
    () => mockAzureFoundation(source, providers),
  );
  if (invalid) throw new PreflightError(invalid);
  for (const name of Object.keys(inputs)) {
    if (Object.hasOwn(vars, name) && !preserved(vars[name], inputs[name]))
      throw new PreflightError(
        'Terraform dropped or converted a value. Check field names and JSON types in ' + name,
      );
  }
  if (vars.intent_applications?.github) {
    await check('Check GitHub repository, installation and branch bindings', () => {
      if (!intentGitHubConfiguration(github)) throw new Error();
    });
  }
  return { stage: 'foundation', sha256: source.sha256, mockPlan: true };
}

async function bootstrap(stage, values, env) {
  requireSettings(env, ['AZURE_BOOTSTRAP_APPROVED_SHA256']);
  const { receipt } = await check('Check the bootstrap binding, schema and reviewed bundle', () =>
    planAzureBootstrap(stage, values),
  );
  const identity = await check(
    'Check AZURE_BOOTSTRAP_APPROVED_SHA256 against the current preview',
    () => approvedBootstrapIdentity(receipt, env),
  );
  await checkIdentity(identity, env);
  return { stage, sha256: receipt.sha256 };
}

function releaseInputs(name, stage, historical, env) {
  const prefix = name.toUpperCase() + '_';
  const required = ['RELEASE_BINDING', 'APPROVED_SHA256'];
  const quorumSmoke = name === 'quorum' && releaseSmokeState(name, stage);
  if (quorumSmoke) required.push('JOURNAL_ANCHOR');
  else if (stage !== 'worker') required.push('RELEASE_FROM');
  if (historical) required.push('CANDIDATE_REVISION', 'DRAIN_BINDING');
  if (name === 'intent') {
    if (!historical) required.push('APPROVED_NPM_SHA256');
    else required.push('JOURNAL_ANCHOR');
    if (stage === 'rollback') required.push('SOURCE_BINDING');
  } else {
    if (quorumTransitions.includes(stage)) required.push('JOURNAL_ANCHOR', 'ACTIVATION_BINDING');
    if (stage === 'smoke-active' || stage === 'smoke-isolation')
      required.push('ACTIVATION_BINDING');
    if (stage === 'restore' || stage === 'readiness')
      required.push('RESTORE_BACKEND', 'RESTORE_TFVARS');
    if (stage === 'reconcile') required.push('JOURNAL_RECONCILIATION');
  }
  requireSettings(
    env,
    required.map((key) => prefix + key),
  );
  // GitHub evaluates the repository switches before selecting an environment.
  const switches = ['RELEASES_ENABLED'];
  if (stage === 'activate') switches.push('ACTIVATION_ENABLED');
  if (name === 'intent' && stage === 'rollback') switches.push('ROLLBACK_ENABLED');
  if (stage === 'restore') switches.push('POOL_RESTORE_ENABLED');
  for (const key of switches) {
    if (env[prefix + key] !== 'true')
      throw new PreflightError('Expected ' + prefix + key + '=true');
  }
  return prefix;
}

const currentRevision = () =>
  execFileSync('git', ['rev-parse', 'HEAD'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();

async function release([name, stage, directory, ...rest], env, head) {
  const intent = name === 'intent';
  const needsCandidate = stage !== 'drain' && stage !== 'deactivate';
  const smoke = releaseSmokeState(name, stage);
  const currentQuorum = name === 'quorum' && (Boolean(smoke) || quorumTransitions.includes(stage));
  if (
    (!intent && name !== 'quorum') ||
    (!currentQuorum && !smoke && !(intent ? intentStages : publicationStages).includes(stage)) ||
    rest.length ||
    (needsCandidate ? !directory : directory !== undefined)
  )
    throw new PreflightError(usage);
  const historical =
    currentQuorum || Boolean(smoke) || (intent ? intentMaintenance(stage) : historicalStage(stage));
  const prefix = releaseInputs(name, stage, historical, env);
  const binding = await check('Invalid ' + prefix + 'RELEASE_BINDING JSON', () =>
    JSON.parse(env[prefix + 'RELEASE_BINDING']),
  );
  await checkIdentity(binding, env);
  const approvedHash = env[prefix + 'APPROVED_SHA256'];
  const supplied = env[prefix + 'CANDIDATE_REVISION'];
  const revision = historical
    ? supplied
    : await check('Cannot resolve trusted checkout revision', head);
  if (!/^[a-f0-9]{40}$/.test(revision) || (supplied && supplied !== revision))
    throw new PreflightError(
      'Check ' + prefix + 'CANDIDATE_REVISION against the trusted checkout or preparation run',
    );
  if (!/^[a-f0-9]{64}$/.test(approvedHash))
    throw new PreflightError('Invalid ' + prefix + 'APPROVED_SHA256');
  if (smoke === 'isolation')
    await check('Check restricted worker egress', () => workerNetworkProfile(binding));
  const verify = intent
    ? preflightIntentRelease
    : currentQuorum
      ? preflightQuorumDeployment
      : preflightQuorumRelease;
  await check(
    'Check candidate files, approvals and ' + name + ' ' + stage + ' deployment settings',
    () =>
      verify({
        stage: smoke && intent ? 'readiness' : stage,
        directory,
        binding,
        revision,
        approvedHash,
        env,
      }),
  );
  return { name, stage, revision, sha256: approvedHash, candidateChecked: needsCandidate };
}

export async function preflightAzure(
  args,
  { env = process.env, head = currentRevision, providers } = {},
) {
  const { positionals, values } = await check(usage, () =>
    parseArgs({
      args,
      allowPositionals: true,
      options: { binding: { type: 'string' }, file: { type: 'string' } },
    }),
  );
  const [stage] = positionals;
  let result;
  if (stage === 'foundation') {
    if (positionals.length !== 1 || !values.file || values.binding !== undefined)
      throw new PreflightError(usage);
    result = await foundation(values.file, env, providers);
  } else if (stage === 'dashboard') {
    if (positionals.length !== 1 || !values.binding || values.file !== undefined)
      throw new PreflightError(usage);
    const { sha256, assets } = await check(
      'Check the dashboard smoke receipt, AZURE_SMOKE_DASHBOARD_SHA256, AZURE_TENANT_ID and INTENT_APPROVED_SHA256',
      () => readDashboardApproval(values.binding, env),
    );
    result = { stage, sha256, assets: Object.keys(assets).length };
  } else if (stage === 'schema' || stage === 'seed') {
    if (
      positionals.length !== 1 ||
      !values.binding ||
      (stage === 'seed') !== (values.file !== undefined)
    )
      throw new PreflightError(usage);
    result = await bootstrap(stage, values, env);
  } else {
    if (Object.keys(values).length) throw new PreflightError(usage);
    result = await release(positionals, env, head);
  }
  return { ...result, offline: true, applied: false, cloudQualified: false };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--help') console.log(usage);
  else {
    try {
      console.log(JSON.stringify(await preflightAzure(args), null, 2));
    } catch (error) {
      console.error(error instanceof PreflightError ? error.message : 'Azure preflight failed');
      process.exitCode = 1;
    }
  }
}
