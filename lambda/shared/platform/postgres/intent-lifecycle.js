import { resumeTrace } from '../telemetry.js';
import { stageFor } from './intent-cursor.js';
import { isDeepStrictEqual } from 'node:util';
import { buildEventRow } from '../../v2-process-keys.js';
import { loadPinnedLibrary } from '../authorization.js';
import { conditionalFailure, PlatformError, requireFields } from '../contracts.js';
import { intentRunVersion, intentScope, intentSignalId } from '../intent-workflow.js';
import { transaction } from './database.js';
import { createIntentRewind } from './intent-rewind.js';
import { checkEditWindow } from './quorum-state.js';
import { lockReviewer, requireWorkflowAccess } from './stage-decisions.js';

const needsWorkflow = ({ enforce, member }) => enforce && member.membershipRole !== 'owner';

// Resolve the run from locked state. The version only fences stale requests.
// The caller never selects a controller route, credential or callback.
export function createIntentLifecycle({
  pool,
  roles,
  library,
  intentLaunch,
  lock,
  read,
  abort,
  put,
  ids,
  clock,
  archiveStageOutputs,
  enqueue,
  saveMeta,
  inventory,
  retireGate,
}) {
  async function withRun({ projectId, intentId, userId, input }, change) {
    const inspect = async (db) => {
      const reviewer = await lockReviewer(db, projectId, userId);
      const meta = await lock(db, intentId);
      if (
        meta.projectId !== projectId ||
        meta.intentId !== intentId ||
        meta.executionId !== intentId
      )
        throw new PlatformError('INTENT_NOT_FOUND', 'Intent not found in this space', 404);
      if (
        !meta.orchestratorRunId ||
        !meta.methodologyRelease ||
        meta.methodologyReleaseTest ||
        meta.agentCli !== 'copilot' ||
        meta.intentRoute !== intentLaunch.route ||
        meta.intentOAuthClientId !== intentLaunch.oauthClientId ||
        input.ifRunVersion !== intentRunVersion(meta)
      )
        throw conditionalFailure('The hosted run changed. Reload this intent.');
      return { reviewer, meta };
    };
    // Catalog reads can require other pool connections. Hold no locks while
    // resolving the pin, then authorize against live membership under lock.
    const before = await transaction(pool, inspect);
    const pinned = needsWorkflow(before.reviewer)
      ? await loadPinnedLibrary(library, before.meta)
      : null;
    return transaction(pool, async (db) => {
      const { reviewer, meta } = await inspect(db);
      const scope = intentScope({
        projectId,
        intentId,
        orchestratorRunId: meta.orchestratorRunId,
        route: intentLaunch.route,
      });
      const run = await read(intentId, 'INTENT#' + scope.orchestratorRunId, db);
      if (!isDeepStrictEqual(run?.scope, scope) || !run.copilot || !run.plan?.stages[run.index])
        throw conditionalFailure();
      const stage = run.plan.stages[run.index];
      const activeLanes = run.section?.lanes.filter((l) => l.state === 'RUNNING') ?? [];
      const sectionStages = run.section
        ? run.plan.stages
            .filter((s) => s.parallelSection === run.section.index)
            .map((s) => s.stageId)
        : null;
      let parked = false;
      const gitBlocked = Boolean(
        meta.hostedGitRecovery?.canCancel &&
        run.github?.blocked &&
        (run.github.pending || meta.hostedGitRecovery.operation === 'check'),
      );
      if (
        gitBlocked ||
        (meta.hostedLanesParked &&
          meta.status === 'RUNNING' &&
          activeLanes.length &&
          !run.section.merging)
      ) {
        for (const lane of activeLanes) {
          const instance = stageFor(run, lane).stageInstanceId;
          const row = await read(intentId, 'STAGE#' + instance, db);
          if (
            !row?.callbackClosed ||
            row.stageCallbackId !== lane.callback ||
            row.orchestratorRunId !== scope.orchestratorRunId ||
            row.attempt !== lane.attempt
          )
            throw conditionalFailure('A lane is still active');
        }
        parked = !gitBlocked;
      }
      const decide = async (stageIds) => {
        if (needsWorkflow(reviewer)) {
          if (!pinned || !isDeepStrictEqual(before.meta, meta))
            throw conditionalFailure('The intent changed during authorization');
          await requireWorkflowAccess(db, roles, { meta, ...reviewer }, pinned.workflow, stageIds);
        }
        resumeTrace(run);
      };
      await checkEditWindow(db, meta);
      return change({
        db,
        meta,
        run,
        stage,
        actor: userId,
        decide,
        sectionStages,
        parked,
        gitBlocked,
      });
    });
  }

  function cancel(request) {
    requireFields(request.input, ['ifRunVersion']);
    return withRun(request, async (context) => {
      const { meta, run, stage, decide } = context;
      if (meta.status === 'CANCELLED') return meta;
      if (
        !context.parked &&
        !context.gitBlocked &&
        !['CREATED', 'WAITING', 'FAILED'].includes(meta.status)
      )
        throw conditionalFailure('Wait for the current stage to park or finish');
      const target =
        meta.status === 'CREATED'
          ? (run.plan.stages.slice(run.index).find((s) => !s.permissions?.automatic) ?? stage)
          : stage;
      await decide(context.sectionStages ?? [target.stageId]);
      return abort(context, 'CANCELLED');
    });
  }

  // Re-arm the original start under the same lease discipline. A concurrent
  // request cannot create a second start or steal a relay's in-flight claim.
  function recover(request) {
    requireFields(request.input, ['ifRunVersion']);
    return withRun(request, async ({ db, meta, run, stage, decide, actor, sectionStages }) => {
      if (
        !['CREATED', 'RUNNING', 'WAITING'].includes(meta.status) ||
        meta.intentReleaseSha256 !== intentLaunch.releaseSha256
      )
        throw conditionalFailure('Expected an active run on its original deployment');
      await decide(sectionStages ?? [stage.stageId]);
      const start = await db.query(
        `SELECT delivered_at, payload, lease_until > now() AS leased FROM workflow_outbox
         WHERE id=$1 AND execution_id=$2 AND run_id=$3 AND signal_name='intent-start' FOR UPDATE`,
        [intentSignalId(run.scope, 'intent-start'), meta.executionId, meta.orchestratorRunId],
      );
      const row = start.rows[0];
      if (row?.payload?.runId !== meta.orchestratorRunId)
        throw conditionalFailure('Missing start receipt');
      if (!row.delivered_at && row.payload.recover === true) return meta;
      if (!row.delivered_at && row.leased) throw conditionalFailure('Start delivery in progress');
      await db.query(
        `UPDATE workflow_outbox SET delivered_at=NULL, lease_id=NULL, lease_until=NULL,
          payload=payload || '{"recover":true}'::jsonb WHERE id=$1`,
        [intentSignalId(run.scope, 'intent-start')],
      );
      await put(
        db,
        buildEventRow({
          executionId: meta.executionId,
          eventId: ids(),
          now: clock(),
          actor,
          type: 'v2.execution.recovery-requested',
          summary: 'Requested recovery of the current workflow',
          stageInstanceId: sectionStages ? null : stage.stageInstanceId,
          sectionIndex: run.section?.index,
        }),
        true,
      );
      return meta;
    });
  }

  const rewind = createIntentRewind({
    withRun,
    intentLaunch,
    archiveStageOutputs,
    enqueue,
    saveMeta,
    inventory,
    retireGate,
    read,
    put,
    ids,
    clock,
  });
  return Object.freeze({ cancel, recover, rewind });
}
