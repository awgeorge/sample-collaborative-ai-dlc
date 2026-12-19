import { manageQuorumDeployment, quorumTransitions } from './quorum-lifecycle.mjs';
import { findCandidate, runPublication } from './azure-release-workflow.mjs';
import {
  historicalStage,
  publicationStages,
  publishQuorumRelease,
} from './publish-quorum-release.mjs';

const profile = {
  name: 'quorum',
  label: 'Quorum',
  publicationStages: [...publicationStages, ...quorumTransitions],
  historicalStage: (stage) => quorumTransitions.includes(stage) || historicalStage(stage),
};
export const candidateArtifact = (github, context, runId) =>
  findCandidate(profile, github, context, runId);
export async function publishFromActions(
  core,
  context,
  env = process.env,
  publish = publishQuorumRelease,
  manage = manageQuorumDeployment,
) {
  const stage = context.payload.inputs?.stage;
  const transition = quorumTransitions.includes(stage);
  try {
    await runPublication(profile, core, context, env, transition ? manage : publish);
  } catch {
    // SDK failures can include request bodies or headers.
    if (transition) {
      core.setFailed(
        'Quorum transition could not be confirmed. Verify the anchored release, admission, site registrations and drain evidence before retrying.',
      );
      return;
    }
    if (stage === 'smoke-stopped' || stage === 'smoke-active') {
      core.setFailed(
        'Quorum smoke check failed. Verify the current journal anchor, approved candidate, host state and drain evidence.',
      );
      return;
    }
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
