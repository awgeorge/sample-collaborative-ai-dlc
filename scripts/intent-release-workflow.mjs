import { findCandidate, runPublication } from './azure-release-workflow.mjs';
import { publishIntentRelease } from './publish-intent-release.mjs';

const profile = {
  name: 'intent',
  label: 'Intent',
  publicationStages: ['worker', 'applications'],
  historicalStage: () => false,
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
    core.setFailed(
      'Intent publication halted. Verify the approved candidate, binding, stopped sites and recorded operations before retrying.',
    );
  }
}
