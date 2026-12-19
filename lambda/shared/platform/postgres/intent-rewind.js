import { refreshAnswerFiles } from './intent-gate-files.js';
import { isDeepStrictEqual } from 'node:util';
import {
  deliveryKey,
  buildEventRow,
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
import { bindIntentGitHub, intentGitBranch } from '../intent-github.js';
import { stageInstanceId } from '../../v2-execution-plan.js';
import { stageFor, sameLane } from './intent-cursor.js';
import { archiveRecord, resetStage } from './intent-restart.js';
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
    !sameLane(job, previous) ||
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
  return job;
}

// Expand a template into its concrete unit instances. A partially executed
// section can retain a prefix only when every lane completed that prefix.
async function snapshot({ db, meta, run, decide }, read, requested) {
  const { stages, namespace, unitProducerId } = run.plan;
  let index = stages.findIndex((s) => s.stageId === requested);
  const records = await db.query(
    "SELECT data FROM process_records WHERE execution_id=$1 AND record_key LIKE 'STAGE#%'",
    [meta.executionId],
  );
  const rows = new Map(records.rows.map(({ data }) => [data.stageInstanceId, data]));
  const slugs = run.dag?.plan.units.map((u) => u.slug) ?? [];
  const instances = stages.map((stage) =>
    stage.parallelSection == null
      ? [stage]
      : slugs.map((unitSlug) => ({
          ...stage,
          unitSlug,
          sectionIndex: stage.parallelSection,
          stageInstanceId: stageInstanceId(
            namespace,
            stage.stageId,
            unitSlug,
            stage.parallelSection,
          ),
        })),
  );
  const reached = (s) => Boolean(rows.get(s.stageInstanceId)?.stageCallbackId);
  const completed = (s) => {
    const row = rows.get(s.stageInstanceId);
    return row?.state === 'SKIPPED' || (row?.state === 'SUCCEEDED' && row.callbackClosed);
  };
  if (index < 0 || !instances[index].some(reached))
    throw new PlatformError('INVALID_REWIND_TARGET', 'Choose an executed stage in the pinned plan');
  const section = stages[index].parallelSection;
  const first = section == null ? index : stages.findIndex((s) => s.parallelSection === section);
  // A worker can close successfully while validation or sensor checks are
  // still pending. Only the controller may advance a lane past those checks.
  const unfinished =
    run.section?.index === section &&
    section != null &&
    run.section.lanes.some((lane) => (lane.index ?? run.section.first) < index);
  if (unfinished || !instances.slice(first, index).flat().every(completed)) index = first;
  const affected = instances.slice(index).flat();
  const touched = affected.map((s) => rows.get(s.stageInstanceId)).filter(Boolean);
  for (const [position, group] of instances.entries()) {
    for (const stage of group) {
      const row = rows.get(stage.stageInstanceId);
      if (
        (position < index && !completed(stage)) ||
        (row &&
          (stage.stageId !== row.stageId ||
            !sameLane(stage, row) ||
            !Number.isSafeInteger(row.attempt) ||
            row.attempt < 0 ||
            (row.stageCallbackId && !row.orchestratorRunId)))
      )
        throw conditionalFailure('Stage history changed before rewind');
    }
  }
  if (run.section) {
    for (const cursor of run.section.lanes.filter((l) => l.state === 'RUNNING')) {
      const row = rows.get(stageFor(run, cursor).stageInstanceId);
      if (
        row?.orchestratorRunId !== meta.orchestratorRunId ||
        row.stageCallbackId !== cursor.callback ||
        row.attempt !== cursor.attempt
      )
        throw conditionalFailure();
    }
  } else if (run.callback) {
    const row = rows.get(stages[run.index].stageInstanceId);
    if (
      row?.orchestratorRunId !== meta.orchestratorRunId ||
      row.stageCallbackId !== run.callback ||
      row.attempt !== (run.attempt ?? 0)
    )
      throw conditionalFailure();
  }
  const decisions = new Set(touched.map((s) => s.stageId));
  decisions.add(stages[index].stageId);
  await decide([...decisions]);
  const retainDag = run.dag && stages.slice(0, index).some((s) => s.stageId === unitProducerId);
  const joins = {};
  for (const stage of stages.slice(0, first)) {
    const id = stage.parallelSection;
    if (id != null) {
      if (!run.joins?.[id]) throw conditionalFailure('Incomplete upstream section');
      joins[id] = run.joins[id];
    }
  }
  const previous = stages[first - 1];
  let checkpoint =
    previous?.parallelSection != null
      ? joins[previous.parallelSection].checkpoint
      : (await priorWorkspace(db, read, run, rows.get(previous?.stageInstanceId)))?.checkpoint;
  if (first && run.workerProfile && !checkpoint?.ref)
    throw conditionalFailure('Missing upstream checkpoint');
  let github;
  if (run.github) {
    const { pins, seed } = run.github;
    if (!seed || !pins) throw conditionalFailure('Missing pinned GitHub source');
    const receipt =
      first && (await read(meta.executionId, 'INTENT_GIT#' + checkpoint.dispatchId, db));
    const initial = first ? receipt?.heads : pins;
    if (
      !initial ||
      initial.length !== pins.length ||
      pins.some((p, i) => p.repo !== initial[i].repo)
    )
      throw conditionalFailure('Missing verified GitHub history');
    github = { pins, seed, initial };
    checkpoint = { ...(checkpoint ?? seed), github: initial };
  }
  // Replay only retained per-lane changes against the new section head.
  // Reusing the full old snapshot would resurrect discarded sibling edits.
  const prefixes = [];
  if (index > first && run.workerProfile) {
    for (const slug of slugs) {
      const prior = instances
        .slice(first, index)
        .flat()
        .findLast((s) => s.unitSlug === slug && reached(s));
      if (!prior) continue;
      const job = await priorWorkspace(db, read, run, rows.get(prior.stageInstanceId));
      if (!job.laneBase?.ref) throw conditionalFailure('Missing lane fork checkpoint');
      prefixes.push({ slug, base: job.laneBase, lane: job.checkpoint });
    }
  }
  const sections = new Set(
    stages
      .slice(index)
      .map((s) => s.parallelSection)
      .filter((id) => id != null),
  );
  // A re-authored DAG may remove or later restore a slug. Keep attempt
  // counters for those identities without leaving orphan stages on the board.
  const resetAttempts = { ...run.resetAttempts };
  if (!retainDag)
    for (const row of touched) {
      if (row.unitSlug) resetAttempts[row.stageInstanceId] = row.attempt + 1;
    }
  const restart = {
    ...(github && { github }),
    ...(Object.keys(resetAttempts).length && { resetAttempts }),
    index,
    checkpoint,
    workerProfile: run.workerProfile,
    predecessor: meta.orchestratorRunId,
    ...(retainDag && { dag: run.dag, joins }),
    ...(prefixes.length && { prefixes }),
  };
  return { restart, touched, sections, fromStageId: stages[index].stageId };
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
    const { fromStageId: requested, guidance = '' } = request.input;
    requireIdentifier(requested, 'fromStageId');
    if (
      typeof guidance !== 'string' ||
      Buffer.byteLength(guidance) > 16384 ||
      guidance.includes('\0')
    )
      throw new PlatformError('INVALID_STEERING', 'Expected up to 16 KiB of guidance');
    return withRun(request, async (context) => {
      const { db, meta, run, actor } = context;
      if (
        (!context.parked &&
          !['SUCCEEDED', 'WAITING', 'FAILED', 'CANCELLED'].includes(meta.status)) ||
        meta.intentReleaseSha256 !== intentLaunch.releaseSha256
      )
        throw conditionalFailure('Rewind requires a parked or finished run on its pinned release');
      const { executionId } = meta;
      if (
        run.github &&
        !isDeepStrictEqual(run.plan.github, bindIntentGitHub(meta, intentLaunch.github))
      )
        throw conditionalFailure('The GitHub repository binding changed');
      if (run.plan.githubDelivery === 1) {
        const delivery = await read(
          executionId,
          deliveryKey(executionId, meta.orchestratorRunId).sk,
          db,
        );
        if (delivery?.lease && delivery.availableAt > clock())
          throw conditionalFailure('GitHub delivery is in progress. Retry rewind shortly.');
      }
      const { stages } = run.plan;
      const { restart, touched, sections, fromStageId } = await snapshot(context, read, requested);
      const { index } = restart;
      const affected = stages.slice(index);
      const stageInstanceIds = touched.map((s) => s.stageInstanceId);
      await requireActiveIntentRelease(db, intentLaunch.releaseSha256);
      const now = clock();
      const scope = { ...run.scope, orchestratorRunId: ids() };
      const restartId = scope.orchestratorRunId;
      const next = {
        ...meta,
        status: 'CREATED',
        orchestratorRunId: restartId,
        ...(restart.github && { branch: intentGitBranch(scope) }),
        startedBy: actor,
        rewindFromStageId: fromStageId,
        ...(sections.size && { constructionAutonomyMode: null, hostedLanesParked: false }),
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
      const copilot = await enqueue(db, scope, next, run.plan, intentLaunch.oauthClientId, restart);
      next.credentialBinding = copilot.binding;
      await retireGate(context, restartId);
      const archived = await archiveStageOutputs(db, scope, {
        stageInstanceIds,
        restartId,
        reason: 'Rewind to ' + fromStageId,
        actor,
      });
      for (const prior of touched) {
        if (prior.unitSlug && !restart.dag) {
          await archiveRecord(db, put, scope, prior, restartId, now);
          await db.query('DELETE FROM process_records WHERE execution_id=$1 AND record_key=$2', [
            executionId,
            prior.sk,
          ]);
        } else await resetStage(db, put, scope, prior, restartId, now, !guidance.trim());
      }
      if (sections.size) {
        const old = await db.query(
          `DELETE FROM process_records WHERE execution_id=$1 AND
          (record_key='UNITPLAN' OR (record_key LIKE 'UNIT#%' AND data->>'sectionIndex'=ANY($2::text[]))) RETURNING data`,
          [executionId, [...sections].map(String)],
        );
        for (const { data } of old.rows) await archiveRecord(db, put, scope, data, restartId, now);
        if (restart.dag) await put(db, restart.dag.plan);
      }
      await refreshAnswerFiles(db, next);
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
          stageInstanceId:
            stages[index].parallelSection == null ? stages[index].stageInstanceId : null,
          sectionIndex: stages[index].parallelSection,
          summary: 'Rewound to ' + fromStageId + ' and archived ' + archived.length + ' artifacts',
        }),
        true,
      );
      await inventory(db, next);
      return { intent: await saveMeta(db, next), steering };
    });
  };
}
