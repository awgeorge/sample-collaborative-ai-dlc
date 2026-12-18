import { isDeepStrictEqual } from 'node:util';
import {
  buildEventRow,
  buildStageRow,
  buildSteeringRow,
  executionTypeStateIndex,
} from '../../v2-process-keys.js';
import {
  conditionalFailure,
  PlatformError,
  requireFields,
  requireIdentifier,
} from '../contracts.js';
import { intentKey } from '../intent-workflow.js';
import { requireActiveIntentRelease } from './intent-drain.js';

// The current run's checkpoint can include work we are about to discard.
// Resolve the last retained stage's closed callback, even on a second rewind.
async function priorWorkspace(db, read, run, previous) {
  if (!previous || !run.workerProfile) return;
  const scope = { ...run.scope, orchestratorRunId: previous.orchestratorRunId };
  const dispatchId = intentKey(scope, previous.stageCallbackId);
  const job = await read(scope.intentId, 'INTENT_JOB#' + dispatchId, db);
  if (
    !isDeepStrictEqual(job?.scope, scope) ||
    job.profile !== run.workerProfile ||
    !['stopping', 'done'].includes(job.state) ||
    job.stageId !== previous.stageId ||
    job.callback !== previous.stageCallbackId ||
    job.checkpoint?.dispatchId !== dispatchId ||
    job.checkpoint.stageInstanceId !== previous.stageInstanceId ||
    !job.checkpoint.ref ||
    job.checkpoint.sha256 !== job.reservation?.sha256 ||
    job.checkpoint.bytes !== job.reservation?.bytes
  )
    throw conditionalFailure('The retained workspace checkpoint is unavailable');
  return job.checkpoint;
}

export function createIntentRewind({
  withRun,
  intentLaunch,
  enqueue,
  saveMeta,
  inventory,
  archiveStageOutputs,
  retireGate,
  read,
  put,
  ids,
  clock,
}) {
  return (request) => {
    requireFields(request.input, ['ifRunVersion', 'fromStageId', 'guidance']);
    const { fromStageId, guidance = '' } = request.input;
    requireIdentifier(fromStageId, 'fromStageId');
    if (
      typeof guidance !== 'string' ||
      Buffer.byteLength(guidance) > 16384 ||
      guidance.includes('\0')
    )
      throw new PlatformError('INVALID_STEERING', 'Expected up to 16 KiB of guidance');
    return withRun(request, async (context) => {
      const { db, meta, run, actor, decide } = context;
      if (
        !['SUCCEEDED', 'WAITING', 'FAILED', 'CANCELLED'].includes(meta.status) ||
        meta.intentReleaseSha256 !== intentLaunch.releaseSha256
      )
        throw conditionalFailure('Rewind requires a parked or finished run on its pinned release');
      const { executionId } = meta;
      const { stages } = run.plan;
      const index = stages.findIndex((s) => s.stageId === fromStageId);
      if (index < 0 || index > run.index)
        throw new PlatformError(
          'INVALID_REWIND_TARGET',
          'Choose an executed stage in the pinned plan',
        );
      const affected = stages.slice(index);
      const stageInstanceIds = affected.map((s) => s.stageInstanceId);
      const records = await db.query(
        'SELECT data FROM process_records WHERE execution_id=$1 AND record_key=ANY($2::text[])',
        [executionId, stages.map((s) => 'STAGE#' + s.stageInstanceId)],
      );
      const rows = new Map(records.rows.map(({ data }) => [data.stageInstanceId, data]));
      for (const [position, stage] of stages.entries()) {
        const row = rows.get(stage.stageInstanceId);
        if (
          (position <= run.index && (!row?.stageCallbackId || !row.orchestratorRunId)) ||
          (row &&
            (row.stageId !== stage.stageId ||
              row.unitSlug ||
              !Number.isSafeInteger(row.attempt) ||
              row.attempt < 0)) ||
          (position < run.index && (!row.callbackClosed || row.state !== 'SUCCEEDED')) ||
          (position === run.index &&
            (row.orchestratorRunId !== meta.orchestratorRunId ||
              row.stageCallbackId !== run.callback ||
              row.attempt !== (run.attempt ?? 0)))
        )
          throw conditionalFailure('Stage history changed before rewind');
      }
      await decide(affected.slice(0, run.index - index + 1).map((s) => s.stageId));
      const checkpoint = await priorWorkspace(
        db,
        read,
        run,
        rows.get(stages[index - 1]?.stageInstanceId),
      );
      await requireActiveIntentRelease(db, intentLaunch.releaseSha256);
      const now = clock();
      const scope = { ...run.scope, orchestratorRunId: ids() };
      const restartId = scope.orchestratorRunId;
      const next = {
        ...meta,
        status: 'CREATED',
        orchestratorRunId: restartId,
        startedBy: actor,
        rewindFromStageId: fromStageId,
        currentStage: null,
        currentPhase: null,
        completedAt: null,
        orchestratorStartedAt: null,
        failure: null,
        failureReason: null,
        pendingHumanTaskId: null,
        resumeRequired: null,
        credentialBinding: null,
      };
      const copilot = await enqueue(db, scope, next, run.plan, intentLaunch.oauthClientId, {
        predecessor: meta.orchestratorRunId,
        index,
        checkpoint,
        workerProfile: run.workerProfile,
      });
      next.credentialBinding = copilot.binding;
      await retireGate(context, restartId);
      const archived = await archiveStageOutputs(db, scope, {
        stageInstanceIds,
        restartId,
        reason: 'Rewind to ' + fromStageId,
        actor,
      });
      for (const stage of affected) {
        const prior = rows.get(stage.stageInstanceId);
        if (!prior) continue;
        await put(
          db,
          {
            executionId,
            sk: 'INTENT_ARCHIVE#' + intentKey(scope, stage.stageInstanceId),
            prior,
            supersededAt: now,
            supersededBy: restartId,
          },
          true,
        );
        await put(db, {
          ...buildStageRow({
            executionId,
            stageId: stage.stageId,
            stageInstanceId: stage.stageInstanceId,
            phase: stage.phase,
            attempt: prior.attempt + 1,
            now,
            pendingCodeCommitRefs: guidance.trim() ? null : prior.pendingCodeCommitRefs,
          }),
          orchestratorRunId: restartId,
        });
      }
      // Corrections bound to retired gates or stages must not be consumed
      // as new instructions on the replacement attempt.
      const pending = await db.query(
        `SELECT s.data FROM process_records s WHERE s.execution_id=$1 AND s.record_key LIKE 'STEER#%'
          AND s.data->>'status'='pending' AND (s.data->>'targetStageId'=ANY($2::text[]) OR EXISTS (
          SELECT FROM process_records g WHERE g.execution_id=$1 AND g.record_key='HUMAN#'||(s.data->>'targetGateId')
          AND g.data->>'stageInstanceId'=ANY($3::text[])))`,
        [executionId, affected.map((s) => s.stageId), stageInstanceIds],
      );
      for (const { data } of pending.rows)
        await put(db, {
          ...data,
          status: 'superseded',
          supersededAt: now,
          supersededBy: restartId,
          ...executionTypeStateIndex({
            executionId,
            type: 'STEER',
            state: 'superseded',
            id: data.steerId,
          }),
        });
      const steering = guidance.trim()
        ? await put(
            db,
            buildSteeringRow({
              executionId,
              steerId: ids(),
              kind: 'rewind',
              message: guidance.trim(),
              targetStageId: fromStageId,
              createdBy: actor,
              now,
            }),
            true,
          )
        : null;
      await put(
        db,
        buildEventRow({
          executionId,
          eventId: ids(),
          now,
          actor,
          type: 'v2.execution.rewound',
          stageInstanceId: stages[index].stageInstanceId,
          summary: 'Rewound to ' + fromStageId + ' and archived ' + archived.length + ' artifacts',
        }),
        true,
      );
      await inventory(db, next);
      return { intent: await saveMeta(db, next), steering };
    });
  };
}
