import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { gatewayPolicyDigest } from '../../gateway-grant.js';
import {
  assertExecutionPlatform,
  conditionalFailure,
  membershipAccessGeneration,
  requireIdentifier,
} from '../contracts.js';
import { connectedCopilotBinding } from '../copilot-authorization.js';
import { intentKey } from '../intent-workflow.js';
import { isPinnedCopilotModel } from '../quorum-model.js';
import { requireIntentAccess } from './access.js';
import { transaction } from './database.js';
import { grantRetired } from './grant-retirement.js';

const denied = () => conditionalFailure('Copilot invocation is unavailable');

// The execution starter owns the credential. Neither an answering reviewer
// nor a worker can select a different connection or project membership.
export async function captureIntentCopilot(db, meta, now, revision) {
  const userId = requireIdentifier(meta.startedBy, 'startedBy');
  const { member } = await requireIntentAccess(db, meta, userId, 'write');
  const connection = (
    await db.query(
      "SELECT data - 'secretReference' AS data FROM copilot_user_connections WHERE user_id=$1 FOR SHARE",
      [userId],
    )
  ).rows[0]?.data;
  const binding = connectedCopilotBinding(connection, now);
  const model = meta.cliModels?.copilot;
  if (
    meta.agentCli !== 'copilot' ||
    !isPinnedCopilotModel(model) ||
    binding.userId !== userId ||
    !binding.githubUserId ||
    !binding.connectionId ||
    !binding.oauthClientId ||
    !Number.isSafeInteger(binding.revision) ||
    !isDeepStrictEqual(binding, meta.credentialBinding) ||
    (revision !== undefined && connection.revision !== revision)
  )
    throw denied();
  return { accessGeneration: membershipAccessGeneration(member), binding, model };
}

// Read-only preflight, then repeat under the same locks after Key Vault.
// The job record is the single-use receipt. Never store a grant or token.
export function createIntentCopilotAuthorization({ pool, binding, oauthClientId, now = Date.now }) {
  requireIdentifier(oauthClientId, 'oauthClientId');
  function check({ scope, claim }, revision) {
    return transaction(pool, async (db) => {
      const { executionId, stageCallbackId, orchestratorRunId } = scope;
      const meta = (
        await db.query('SELECT data FROM executions WHERE execution_id=$1 FOR UPDATE', [
          executionId,
        ])
      ).rows[0]?.data;
      if (
        !meta ||
        meta.status !== 'RUNNING' ||
        meta.pendingHumanTaskId ||
        meta.projectId !== scope.projectId ||
        meta.intentId !== scope.intentId ||
        executionId !== meta.intentId ||
        meta.orchestratorRunId !== orchestratorRunId
      )
        throw denied();
      assertExecutionPlatform(meta, binding);
      const read = async (key) =>
        (
          await db.query(
            'SELECT data FROM process_records WHERE execution_id=$1 AND record_key=$2 FOR UPDATE',
            [executionId, key],
          )
        ).rows[0]?.data;
      const run = await read('INTENT#' + orchestratorRunId);
      if (
        !run?.copilot ||
        run.callback !== stageCallbackId ||
        run.scope.projectId !== scope.projectId ||
        run.scope.intentId !== executionId ||
        run.scope.orchestratorRunId !== orchestratorRunId
      )
        throw denied();
      const stage = run.plan.stages[run.index];
      const row = await read('STAGE#' + stage.stageInstanceId);
      const sk = 'INTENT_JOB#' + intentKey(run.scope, stageCallbackId);
      const job = await read(sk);
      if (
        stage.stageId !== scope.stageId ||
        gatewayPolicyDigest(stage.policy) !== scope.policyDigest ||
        row?.stageCallbackId !== stageCallbackId ||
        row.orchestratorRunId !== orchestratorRunId ||
        row.callbackClosed ||
        row.attempt !== 0 ||
        row.stageId !== stage.stageId ||
        row.unitSlug != null ||
        job?.state !== 'sent' ||
        job.redeemedAt ||
        job.reservation ||
        job.profile !== run.workerProfile ||
        job.callback !== stageCallbackId ||
        job.grantId !== scope.grantId ||
        job.stageId !== stage.stageId ||
        !isDeepStrictEqual(job.scope, run.scope) ||
        job.claimHash !== createHash('sha256').update(claim).digest('hex') ||
        Math.floor(Date.parse(job.issuedAt) / 1000) !== scope.issuedAt
      )
        throw denied();
      const current = await captureIntentCopilot(db, meta, now(), revision);
      const expiresAt = Math.min(scope.expiresAt * 1000, Date.parse(job.deadline));
      if (
        current.binding.oauthClientId !== oauthClientId ||
        !isDeepStrictEqual(run.copilot, current) ||
        (await grantRetired(db, scope)) ||
        !(expiresAt > now())
      )
        throw denied();
      if (revision !== undefined) {
        await db.query(
          "UPDATE process_records SET data=(data-'claimHash') || $3::jsonb WHERE execution_id=$1 AND record_key=$2",
          [executionId, sk, { redeemedAt: new Date(now()).toISOString() }],
        );
      }
      return { userId: meta.startedBy, binding: current.binding, expiresAt };
    });
  }
  return {
    authorizeInvocation: (request) => check(request),
    consumeInvocation: (request, revision) => check(request, revision),
  };
}
