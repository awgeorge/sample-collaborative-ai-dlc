import { findCandidate, runPublication } from './azure-release-workflow.mjs';
import {
  intentMaintenance,
  intentStages,
  publishIntentRelease,
} from './publish-intent-release.mjs';

const profile = {
  name: 'intent',
  label: 'Intent',
  prepareOnPush: true,
  publicationStages: intentStages,
  historicalStage: intentMaintenance,
};
export const candidateArtifact = (github, context, runId) =>
  findCandidate(profile, github, context, runId);
export async function publishFromActions(
  core,
  context,
  env = process.env,
  publish = publishIntentRelease,
) {
  try {
    await runPublication(profile, core, context, env, publish);
  } catch {
    // Never report raw SDK errors, settings, IDs of runs or session data.
    const stage = context.payload.inputs?.stage;
    if (stage === 'smoke-stopped' || stage === 'smoke-active') {
      core.setFailed(
        'Intent smoke check failed. Verify the current journal anchor, approved candidate, host state and drain evidence.',
      );
      return;
    }
    if (intentMaintenance(stage)) {
      core.setFailed(
        stage === 'drain' || stage === 'rollback'
          ? 'Intent maintenance halted. Admission may be closed while work finishes. Check drain evidence, pinned routes and recorded deployments before retrying.'
          : 'Intent readiness or activation could not be verified. Check the current receipt, admission, registrations and drain evidence before retrying.',
      );
      return;
    }
    core.setFailed(
      'Intent publication halted. Verify both release and npm approvals, binding, stopped sites and recorded operations before retrying.',
    );
  }
}
