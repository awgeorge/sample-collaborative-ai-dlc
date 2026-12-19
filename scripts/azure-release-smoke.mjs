import { deploymentDigest, intentDashboardDigest } from './azure-deployment-evidence.mjs';
import { isDeepStrictEqual } from 'node:util';
import { verifyReleaseIdentity } from './azure-release-identity.mjs';
import { approvedAnchor } from './quorum-release-journal.mjs';
import { publishIntentRelease } from './publish-intent-release.mjs';
import { smokeQuorumDeployment } from './quorum-lifecycle.mjs';

// Smoke dispatches can address historical preparation runs. They never
// become publication stages or select a caller-provided command.
export function releaseSmokeState(name, stage) {
  if (name !== 'intent' && name !== 'quorum') return;
  if (stage === 'smoke-stopped') return 'stopped';
  if (stage === 'smoke-active') return 'active';
}

export async function smokeRelease(name, state, directory, check, services) {
  const { env } = services;
  const prefix = name.toUpperCase();
  const input = await check('release settings', () => {
    const binding = JSON.parse(env[prefix + '_RELEASE_BINDING']);
    const revision = env[prefix + '_CANDIDATE_REVISION'];
    const approvedHash = env[prefix + '_APPROVED_SHA256'];
    const anchor = approvedAnchor(env[prefix + '_JOURNAL_ANCHOR']);
    if (!anchor || !/^[a-f0-9]{40}$/.test(revision) || !/^[a-f0-9]{64}$/.test(approvedHash))
      throw new Error('Missing release pins');
    verifyReleaseIdentity(binding, env);
    return { directory, binding, revision, approvedHash, anchor };
  });
  let drain;
  if (name === 'intent') {
    // Pin the only read-only lifecycle stage. No operator-supplied stage
    // reaches the publisher, even if activation or rollback is enabled.
    const result = await check('intent readiness', () =>
      publishIntentRelease({
        ...services,
        ...input,
        stage: 'readiness',
        log: () => {},
      }),
    );
    await check('intent admission and host state', () => {
      const active = state === 'active';
      if (
        !result.ready ||
        result.active !== active ||
        (input.binding.dashboard && result.dashboardRunning !== active) ||
        !isDeepStrictEqual(result.journal_anchor, input.anchor)
      )
        throw new Error('Unexpected active release or sites');
    });
    drain = result.drain;
  } else {
    drain = await smokeQuorumDeployment({ ...input, state }, check, services);
  }
  const dashboard = input.binding.dashboard;
  const dashboardRouteSha256 =
    name === 'quorum'
      ? drain.dashboardRouteSha256
      : dashboard &&
        intentDashboardDigest(
          dashboard.APPLICATION_ORIGIN,
          `api://${dashboard.ENTRA_API_AUDIENCE}/${dashboard.ENTRA_API_SCOPE}`,
        );
  return {
    deploymentSha256: deploymentDigest(input.binding),
    ...(dashboardRouteSha256 && { dashboardRouteSha256 }),
    state,
    sha256: input.approvedHash,
    revision: input.revision,
    queuesChecked: drain.queuesChecked,
  };
}
