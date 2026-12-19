import { hash } from 'node:crypto';
import { uuid } from './azure-release-identity.mjs';
import { readPlatformJsonFile } from './platform-json.mjs';

// Require the completed stage, including its last verification, rather than
// accepting a preview or partial report from an earlier version of the tools.
const finalChecks = {
  seed: 'methodology blobs',
  intent: 'intent admission and host state',
  quorum: 'stable Quorum journal',
};

const fingerprint = (...parts) => hash('sha256', JSON.stringify(parts));

// Never transfer the publisher, release or drain bindings to the tenant probe.
// Compare only the common deployment coordinates and the verified routes.
export function deploymentDigest({ tenant_id, subscription_id, prefix }) {
  if (!uuid.test(tenant_id) || !uuid.test(subscription_id) || !/^[a-z][a-z0-9]{5,15}$/.test(prefix))
    throw new Error('Invalid deployment target');
  return fingerprint(tenant_id.toLowerCase(), subscription_id.toLowerCase(), prefix);
}

export function workerPoolDigest({ pool_origin, worker_digest, pool_settings }) {
  const { max_sessions, public_key_sha256, route_sha256, copilot_egress } = pool_settings;
  return fingerprint(
    pool_origin,
    worker_digest,
    max_sessions,
    public_key_sha256,
    route_sha256,
    copilot_egress,
  );
}

export const intentDashboardDigest = (origin, scope) => fingerprint('intent', origin, scope);
export const quorumDashboardDigest = (api, broker) => fingerprint('quorum', api, broker);

// Receipts are not signatures. The evidence-file hash must come from a
// separate trusted channel before a live run can consume this bundle.
export async function readDeploymentEvidence(
  { deployment, live, 'require-isolation': requireIsolation },
  { frontend, routes },
  env,
) {
  const { value, sha256 } = await readPlatformJsonFile(deployment, {
    kind: 'deployment evidence',
    code: 'INVALID_EVIDENCE',
    maxBytes: 32768,
  });
  const target = deploymentDigest({
    tenant_id: env.AZURE_TENANT_ID,
    subscription_id: env.AZURE_SUBSCRIPTION_ID,
    prefix: new URL(frontend.VITE_YJS_SERVER_URL).hostname.split('-yjs.')[0],
  });
  const stages = {
    seed: env.AZURE_BOOTSTRAP_APPROVED_SHA256,
    intent: env.INTENT_APPROVED_SHA256,
    ...(env.QUORUM_APPROVED_SHA256 && { quorum: env.QUORUM_APPROVED_SHA256 }),
  };
  const workers = requireIsolation ? Object.keys(stages).length - 1 : 0;
  if (
    ((live || env.AZURE_DEPLOYMENT_EVIDENCE_SHA256 !== undefined) &&
      sha256 !== env.AZURE_DEPLOYMENT_EVIDENCE_SHA256) ||
    Object.keys(value).length !== Object.keys(stages).length + workers
  )
    throw new Error('Invalid evidence bundle');

  const now = Date.now();
  let oldest = now;
  function verify(receipt, stage, approved, finalCheck) {
    const time = Date.parse(receipt.verifiedAt);
    if (
      receipt.stage !== stage ||
      receipt.verified !== true ||
      receipt.cloudQualified !== false ||
      !Array.isArray(receipt.checks) ||
      receipt.checks.at(-1) !== finalCheck ||
      receipt.deploymentSha256 !== target ||
      !/^[a-f0-9]{64}$/.test(approved) ||
      receipt.sha256 !== approved ||
      !Number.isFinite(time) ||
      new Date(time).toISOString() !== receipt.verifiedAt ||
      time > now
    )
      throw new Error('Deployment evidence mismatch');
    oldest = Math.min(oldest, time);
    return time;
  }
  for (const [stage, approved] of Object.entries(stages)) {
    const receipt = value[stage];
    const activeAt = verify(receipt, stage, approved, finalChecks[stage]);
    if (stage === 'seed') {
      if (!Number.isSafeInteger(receipt.objectsVerified) || receipt.objectsVerified < 2)
        throw new Error('Incomplete methodology evidence');
      continue;
    }
    const route =
      stage === 'intent'
        ? intentDashboardDigest(frontend.VITE_APP_ORIGIN, frontend.VITE_ENTRA_API_SCOPE)
        : quorumDashboardDigest(
            new URL(routes['/api/']).hostname,
            new URL(routes['/api/agent-auth/copilot/']).hostname,
          );
    if (
      receipt.state !== 'active' ||
      receipt.dashboardRouteSha256 !== route ||
      typeof receipt.revision !== 'string' ||
      !/^[a-f0-9]{40}$/.test(receipt.revision) ||
      !Number.isSafeInteger(receipt.queuesChecked) ||
      receipt.queuesChecked < 2 ||
      receipt.queuesChecked > 17
    )
      throw new Error('Invalid host evidence');
    if (requireIsolation) {
      const probe = value[stage + '-isolation'];
      const isolatedAt = verify(probe, stage, approved, 'worker isolation and session retirement');
      if (
        isolatedAt > activeAt ||
        probe.state !== 'isolation' ||
        probe.revision !== receipt.revision ||
        probe.queuesChecked !== receipt.queuesChecked ||
        typeof receipt.poolSha256 !== 'string' ||
        !/^[a-f0-9]{64}$/.test(receipt.poolSha256) ||
        probe.poolSha256 !== receipt.poolSha256 ||
        probe.isolation?.version !== 1 ||
        probe.isolation.workerDigest !== receipt.workerDigest ||
        probe.isolation.copilotEgress !== receipt.copilotEgress ||
        !/^sha256:[0-9a-f]{64}$/.test(probe.isolation.workerDigest) ||
        !['standard', 'business', 'enterprise', 'individual'].includes(
          probe.isolation.copilotEgress,
        )
      )
        throw new Error('Missing matching worker isolation evidence');
    }
  }
  const validUntil = oldest + 60 * 60 * 1000;
  if (now >= validUntil) throw new Error('Stale deployment evidence');
  return {
    deploymentSha256: target,
    evidenceSha256: sha256,
    seedSha256: stages.seed,
    validUntil,
    ...(workers && { isolationReceipts: workers }),
  };
}
