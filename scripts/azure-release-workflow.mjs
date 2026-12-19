import path from 'node:path';
import { smokeAzure } from './azure-smoke.mjs';

// Smoke dispatches can address historical preparation runs. They never
// become publication stages or select a caller-provided command.
function smokeState(profile, stage) {
  if (stage === 'smoke-stopped') return 'stopped';
  if (stage === 'smoke-active' && profile.name === 'intent') return 'active';
}

// Never download arbitrary workflow artifacts onto the private release runner.
export async function findCandidate(profile, github, context, runId) {
  if (!/^[1-9][0-9]*$/.test(runId) || !Number.isSafeInteger(Number(runId)))
    throw new Error('Supply the successful prepare run ID');
  const stage = context.payload.inputs?.stage;
  const state = smokeState(profile, stage);
  if (!state && !profile.publicationStages.includes(stage))
    throw new Error('Unknown ' + profile.label + ' release stage');
  const { data } = await github.rest.actions.getWorkflowRun({
    ...context.repo,
    run_id: Number(runId),
  });
  if (
    data.path !== '.github/workflows/' + profile.name + '-release.yml' ||
    (data.event !== 'workflow_dispatch' && !(profile.prepareOnPush && data.event === 'push')) ||
    data.conclusion !== 'success' ||
    data.head_repository?.id !== context.payload.repository.id ||
    data.head_branch !== context.payload.repository.default_branch ||
    !/^[a-f0-9]{40}$/.test(data.head_sha) ||
    (!state && !profile.historicalStage(stage) && data.head_sha !== context.sha) ||
    !Number.isSafeInteger(data.run_attempt) ||
    data.run_attempt < 1
  )
    throw new Error(
      'Expected a successful ' +
        profile.label +
        ' preparation for the approved default-branch revision',
    );
  return { name: profile.name + '-' + runId + '-' + data.run_attempt, revision: data.head_sha };
}

export async function runPublication(profile, core, context, env, publish, smoke = smokeAzure) {
  const prefix = profile.name.toUpperCase();
  const stage = context.payload.inputs?.stage;
  const state = smokeState(profile, stage);
  const revision = env[prefix + '_CANDIDATE_REVISION'];
  if (
    context.eventName !== 'workflow_dispatch' ||
    context.ref !== 'refs/heads/' + context.payload.repository.default_branch ||
    (!state && !profile.publicationStages.includes(stage)) ||
    !/^[a-f0-9]{40}$/.test(revision) ||
    (!state && !profile.historicalStage(stage) && revision !== context.sha) ||
    !/^[a-f0-9]{64}$/.test(env[prefix + '_APPROVED_SHA256'])
  )
    throw new Error('Missing protected release settings');
  const directory = path.join(env.RUNNER_TEMP, profile.name + '-candidate');
  const getAssertion = () => core.getIDToken('api://AzureADTokenExchange');
  const receipt = state
    ? await smoke([profile.name, state, directory, '--live'], { env, getAssertion })
    : await publish({
        stage,
        revision,
        directory,
        binding: JSON.parse(env[prefix + '_RELEASE_BINDING']),
        approvedHash: env[prefix + '_APPROVED_SHA256'],
        env,
        getAssertion,
      });
  await core.summary
    .addHeading('Verified ' + profile.label + ' ' + stage)
    .addCodeBlock(JSON.stringify(receipt, null, 2), 'json')
    .write();
}
