import path from 'node:path';
import {
  historicalStage,
  publicationStages,
  publishQuorumRelease,
} from './publish-quorum-release.mjs';

// Never download arbitrary workflow artifacts onto the private release runner.
export async function candidateArtifact(github, context, runId) {
  if (!/^[1-9][0-9]*$/.test(runId) || !Number.isSafeInteger(Number(runId)))
    throw new Error('Supply the successful prepare run ID');
  const stage = context.payload.inputs?.stage;
  if (!publicationStages.includes(stage)) throw new Error('Unknown Quorum release stage');
  const { data } = await github.rest.actions.getWorkflowRun({
    ...context.repo,
    run_id: Number(runId),
  });
  if (
    data.path !== '.github/workflows/quorum-release.yml' ||
    data.event !== 'workflow_dispatch' ||
    data.conclusion !== 'success' ||
    data.head_repository?.id !== context.payload.repository.id ||
    data.head_branch !== context.payload.repository.default_branch ||
    !/^[a-f0-9]{40}$/.test(data.head_sha) ||
    (!historicalStage(stage) && data.head_sha !== context.sha) ||
    !Number.isSafeInteger(data.run_attempt) ||
    data.run_attempt < 1
  )
    throw new Error(
      'Expected a successful Quorum preparation for the approved default-branch revision',
    );
  return { name: 'quorum-' + runId + '-' + data.run_attempt, revision: data.head_sha };
}

export async function publishFromActions(
  core,
  context,
  env = process.env,
  publish = publishQuorumRelease,
) {
  try {
    const stage = context.payload.inputs?.stage;
    const revision = env.QUORUM_CANDIDATE_REVISION;
    if (
      context.eventName !== 'workflow_dispatch' ||
      context.ref !== 'refs/heads/' + context.payload.repository.default_branch ||
      !publicationStages.includes(stage) ||
      !/^[a-f0-9]{40}$/.test(revision) ||
      (!historicalStage(stage) && revision !== context.sha) ||
      !/^[a-f0-9]{64}$/.test(env.QUORUM_APPROVED_SHA256)
    )
      throw new Error('Missing protected release settings');
    const receipt = await publish({
      stage,
      revision,
      directory: path.join(env.RUNNER_TEMP, 'quorum-candidate'),
      binding: JSON.parse(env.QUORUM_RELEASE_BINDING),
      approvedHash: env.QUORUM_APPROVED_SHA256,
      env,
      getAssertion: () => core.getIDToken('api://AzureADTokenExchange'),
    });
    await core.summary
      .addHeading('Verified Quorum ' + receipt.stage)
      .addCodeBlock(JSON.stringify(receipt, null, 2), 'json')
      .write();
  } catch {
    // SDK failures can include request bodies or headers.
    const stage = context.payload.inputs?.stage;
    if (stage === 'history') {
      core.setFailed(
        'Quorum journal history could not be verified. Check retained versions, operation IDs, stopped routes and drain evidence before selecting a source.',
      );
      return;
    }
    if (stage === 'reconcile') {
      core.setFailed(
        'Quorum journal reconciliation halted. Check the approved Blob versions, history digest, operation IDs, stopped routes and drain evidence.',
      );
      return;
    }
    if (stage === 'recover' || stage === 'rollback') {
      core.setFailed(
        'Quorum ZIP deployment halted. Check the approved release, journal, destination routes and drain evidence before retrying.',
      );
      return;
    }
    core.setFailed(
      stage === 'readiness'
        ? 'Quorum rollback readiness could not be verified. Check the approved releases, stopped routes, drain evidence and Terraform plan.'
        : 'Quorum publication halted. Check the approved source, candidate, binding and release journal before recovery.',
    );
  }
}
