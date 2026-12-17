import path from 'node:path';
import { publishQuorumRelease } from './publish-quorum-release.mjs';

// Never download arbitrary workflow artifacts onto the private release runner.
export async function candidateArtifact(github, context, runId) {
  if (!/^[1-9][0-9]*$/.test(runId) || !Number.isSafeInteger(Number(runId)))
    throw new Error('Supply the successful prepare run ID');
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
    data.head_sha !== context.sha ||
    !Number.isSafeInteger(data.run_attempt) ||
    data.run_attempt < 1
  )
    throw new Error(
      'Expected a successful Quorum preparation for this exact default-branch commit',
    );
  return 'quorum-' + runId + '-' + data.run_attempt;
}

export async function publishFromActions(
  core,
  context,
  env = process.env,
  publish = publishQuorumRelease,
) {
  try {
    if (
      context.eventName !== 'workflow_dispatch' ||
      context.ref !== 'refs/heads/' + context.payload.repository.default_branch ||
      !['worker', 'applications'].includes(env.RELEASE_STAGE) ||
      !/^[a-f0-9]{64}$/.test(env.QUORUM_APPROVED_SHA256)
    )
      throw new Error('Missing protected release settings');
    const receipt = await publish({
      stage: env.RELEASE_STAGE,
      revision: context.sha,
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
    core.setFailed(
      'Quorum publication halted. Check the release binding, approval and any submitted operations before retrying.',
    );
  }
}
