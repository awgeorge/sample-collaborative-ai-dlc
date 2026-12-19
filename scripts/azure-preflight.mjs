import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { approvedBootstrapIdentity, planAzureBootstrap } from './azure-bootstrap.mjs';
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

const usage = `npm run azure:preflight -- schema --binding target.json
npm run azure:preflight -- seed --binding target.json --file bundle.json
npm run azure:preflight -- intent <${intentStages.join('|')}> [candidate-directory]
npm run azure:preflight -- quorum <${publicationStages.join('|')}> <candidate-directory>
Use the stage's approved environment settings. Only intent drain omits the candidate directory.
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
  if (stage !== 'worker') required.push('RELEASE_FROM');
  if (historical) required.push('CANDIDATE_REVISION', 'DRAIN_BINDING');
  if (name === 'intent') {
    if (!historical) required.push('APPROVED_NPM_SHA256');
    else required.push('JOURNAL_ANCHOR');
    if (stage === 'rollback') required.push('SOURCE_BINDING');
  } else {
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
  if (
    (!intent && name !== 'quorum') ||
    !(intent ? intentStages : publicationStages).includes(stage) ||
    rest.length ||
    (stage === 'drain' ? directory !== undefined : !directory)
  )
    throw new PreflightError(usage);
  const historical = intent ? intentMaintenance(stage) : historicalStage(stage);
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
  const verify = intent ? preflightIntentRelease : preflightQuorumRelease;
  await check(
    'Check candidate files, approvals and ' + name + ' ' + stage + ' deployment settings',
    () => verify({ stage, directory, binding, revision, approvedHash, env }),
  );
  return { name, stage, revision, sha256: approvedHash, candidateChecked: stage !== 'drain' };
}

export async function preflightAzure(args, { env = process.env, head = currentRevision } = {}) {
  const { positionals, values } = await check(usage, () =>
    parseArgs({
      args,
      allowPositionals: true,
      options: { binding: { type: 'string' }, file: { type: 'string' } },
    }),
  );
  const [stage] = positionals;
  let result;
  if (stage === 'schema' || stage === 'seed') {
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
