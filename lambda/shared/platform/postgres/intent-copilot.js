import { resumeTrace } from '../telemetry.js';
import { cursorFor, stageFor, sameLane } from './intent-cursor.js';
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
import { intentWorkspaceMode } from '../intent-session.js';
import { intentKey } from '../intent-workflow.js';
import { isPinnedCopilotModel } from '../quorum-model.js';
import { requireIntentAccess } from './access.js';
import { transaction } from './database.js';
import { grantRetired } from './grant-retirement.js';

const denied = () => conditionalFailure('Copilot invocation is unavailable');

// ask_question parks the execution before run-stage records usage and saves
// its conversation. Only the same worker may finish that handoff.
const finishPark = new Set([
  'store.getExecution',
  'store.getStage',
  'store.getHumanTask',
  'store.recordMetric',
  'store.updateStageState',
  'store.appendEvent',
]);

// The execution starter owns the credential. Neither an answering reviewer
// nor a worker can select a different connection or project membership.
export async function captureIntentCopilot(db, meta, now, { revision, launchClientId } = {}) {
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
    (launchClientId === undefined
      ? !isDeepStrictEqual(binding, meta.credentialBinding)
      : meta.credentialBinding != null || binding.oauthClientId !== launchClientId) ||
    (revision !== undefined && connection.revision !== revision)
  )
    throw denied();
  return { accessGeneration: membershipAccessGeneration(member), binding, model };
}

// Read-only preflight, then repeat under the same locks after Key Vault.
// The job record is the single-use receipt. Never store a grant or token.
export function createIntentCopilotAuthorization({ pool, binding, oauthClientId, now = Date.now }) {
  requireIdentifier(oauthClientId, 'oauthClientId');
  function check(
    { scope, claim },
    { revision, leaseUntil, session, operation, attachmentId, workspace } = {},
  ) {
    return transaction(pool, async (db) => {
      const { executionId, stageCallbackId, orchestratorRunId } = scope;
      const engine = operation !== undefined;
      const meta = (
        await db.query('SELECT data FROM executions WHERE execution_id=$1 FOR UPDATE', [
          executionId,
        ])
      ).rows[0]?.data;
      if (
        !meta ||
        !(
          (meta.status === 'RUNNING' && !meta.pendingHumanTaskId) ||
          (finishPark.has(operation) && meta.status === 'WAITING' && meta.pendingHumanTaskId)
        ) ||
        scope.mode !== 'stage' ||
        Boolean(scope.unitSlug) !== (scope.sectionIndex !== null) ||
        !stageCallbackId ||
        !orchestratorRunId ||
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
      const cursor = cursorFor(run, stageCallbackId);
      if (
        !run?.copilot ||
        cursor?.callback !== stageCallbackId ||
        run.scope.projectId !== scope.projectId ||
        run.scope.intentId !== executionId ||
        run.scope.orchestratorRunId !== orchestratorRunId
      )
        throw denied();
      const stage = stageFor(run, cursor);
      const row = await read('STAGE#' + stage.stageInstanceId);
      const sk = 'INTENT_JOB#' + intentKey(run.scope, stageCallbackId);
      const job = await read(sk);
      if (
        stage.stageId !== scope.stageId ||
        gatewayPolicyDigest(stage.policy) !== scope.policyDigest ||
        row?.stageCallbackId !== stageCallbackId ||
        row.orchestratorRunId !== orchestratorRunId ||
        row.callbackClosed ||
        row.attempt !== (cursor.attempt ?? 0) ||
        row.stageId !== stage.stageId ||
        !sameLane(row, stage) ||
        !sameLane(stage, scope) ||
        !job ||
        !sameLane(job, stage) ||
        job?.state !== 'sent' ||
        job.reservation ||
        job.profile !== run.workerProfile ||
        job.callback !== stageCallbackId ||
        job.grantId !== scope.grantId ||
        job.stageId !== stage.stageId ||
        !isDeepStrictEqual(job.scope, run.scope) ||
        Math.floor(Date.parse(job.issuedAt) / 1000) !== scope.issuedAt
      )
        throw denied();
      if (engine) {
        if (
          meta.status === 'WAITING' &&
          (!job.redeemedAt || row.pendingHumanTaskId !== meta.pendingHumanTaskId)
        )
          throw denied();
        // Only these bootstrap reads precede the one-shot redemption.
        if (
          job.redeemedAt
            ? !(job.leaseUntil > now())
            : !['store.getStage', 'store.getExecution'].includes(operation)
        )
          throw denied();
      } else if (session) {
        // A tool must belong to the already redeemed, still active CLI turn.
        if (
          !job.redeemedAt ||
          !(job.leaseUntil > now()) ||
          row.state !== 'RUNNING' ||
          row.cli !== 'copilot' ||
          session.stageInstanceId !== stage.stageInstanceId ||
          session.stageAttempt !== row.attempt ||
          session.model !== run.copilot.model ||
          (stage.policy && session.validationRound !== cursor.round)
        )
          throw denied();
      } else if (
        job.redeemedAt ||
        job.claimHash !== createHash('sha256').update(claim).digest('hex')
      ) {
        throw denied();
      }
      const current = await captureIntentCopilot(db, meta, now(), { revision });
      const expiresAt = Math.min(scope.expiresAt * 1000, Date.parse(job.deadline));
      if (
        current.binding.oauthClientId !== oauthClientId ||
        !isDeepStrictEqual(run.copilot, current) ||
        (await grantRetired(db, scope)) ||
        !(expiresAt > now())
      )
        throw denied();
      resumeTrace(job);
      if (workspace) {
        const mode = intentWorkspaceMode(run.plan, stage);
        if (
          !mode ||
          !session?.checkpointOwner ||
          meta.status !== 'RUNNING' ||
          !run.github?.seed ||
          !isDeepStrictEqual(
            run.plan.github.map((b) => b.repo),
            meta.repos,
          )
        )
          throw denied();
        return mode;
      }
      if (attachmentId !== undefined) {
        const file =
          run.plan.issueFiles?.find((pin) => pin.attachmentId === attachmentId) ??
          job.answerFiles?.find((pin) => pin.attachmentId === attachmentId);
        if (!file || !job.redeemedAt || !(job.leaseUntil > now()) || meta.status !== 'RUNNING')
          throw denied();
        return file;
      }
      if (revision !== undefined) {
        if (!Number.isSafeInteger(leaseUntil) || leaseUntil > expiresAt || leaseUntil <= now())
          throw denied();
        await db.query(
          "UPDATE process_records SET data=(data-'claimHash') || $3::jsonb WHERE execution_id=$1 AND record_key=$2",
          [executionId, sk, { redeemedAt: new Date(now()).toISOString(), leaseUntil }],
        );
      }
      return { userId: meta.startedBy, binding: current.binding, expiresAt };
    });
  }
  return {
    authorizeInvocation: (request) => check(request),
    consumeInvocation: (request, revision, leaseUntil) => check(request, { revision, leaseUntil }),
    authorizeEngine: (scope, operation) => check({ scope }, { operation }),
    authorizeAttachment: (scope, attachmentId, session) =>
      check(
        { scope },
        session
          ? { session, attachmentId }
          : { operation: 'blob.readAttachmentChunk', attachmentId },
      ),
    authorizeWorkspace: (scope, session) => check({ scope }, { session, workspace: true }),
    authorizeTool: (scope, session) => check({ scope }, { session }),
  };
}
