import { refreshAnswerFiles } from './intent-gate-files.js';
import { resetStage } from './intent-restart.js';
import { beginGitPublication } from './intent-github.js';
import { isDeepStrictEqual } from 'node:util';
import { selectCurrentArtifactHeads } from '../../artifact-identity.js';
import {
  effectiveSkeleton,
  skeletonCeremonyDisabled,
  unitCompletion,
} from '../../unit-completion.js';
import { unitStageSkipReason } from '../../unit-kind-pruning.js';
import { offeredValidationChoice } from '../../validation-approval.js';
import { UNIT_DAG_ARTIFACT } from '../../v2-execution-plan.js';
import {
  buildUnitPlanRow,
  buildUnitRow,
  buildStageRow,
  executionTypeStateIndex,
  unitLaneId,
  unitKey,
} from '../../v2-process-keys.js';
import { parseBoltDag } from '../../v2-sensor-contract.js';
import { conditionalFailure } from '../contracts.js';
import { intentKey } from '../intent-workflow.js';
import { readArtifactEntries } from './artifact-rows.js';
import { stageFor } from './intent-cursor.js';
import { checkEditWindow } from './quorum-state.js';

const running = { state: 'RUNNING' };
const waiting = { state: 'WAITING' };

// Resolve the producer's canonical authored artifact under the same lock as
// the stage decision. A worker's result never supplies scheduling state.
async function dagSource({ db, meta, row }) {
  const heads = selectCurrentArtifactHeads(
    (await readArtifactEntries(db, meta, true)).map((r) => r.view),
    meta.intentId,
  ).filter(
    (h) =>
      h.artifact_type === UNIT_DAG_ARTIFACT &&
      h.created_by_stage_instance_id === row.stageInstanceId &&
      (h.stage_attempt ?? 0) === row.attempt &&
      !h.stale_since &&
      !h.unit_slug,
  );
  if (heads.length !== 1) return null;
  const [head] = heads;
  const parsed = parseBoltDag(head.content);
  if (!parsed.ok) return null;
  return {
    id: head.id,
    hash: head.content_hash,
    batches: parsed.batches,
    units: parsed.units.map((u) => ({
      slug: u.name,
      dependsOn: u.depends_on,
      kind: u.kind ?? null,
    })),
  };
}

function review(context, kind, unitPlan) {
  const { run, meta } = context;
  const { index, batch, revision, solo, skeletonTaskId } = run.section;
  const sectionStages = run.plan.stages.filter((s) => s.parallelSection === index);
  const task = {
    projectId: meta.projectId,
    intentId: meta.intentId,
    executionId: meta.executionId,
    orchestratorRunId: meta.orchestratorRunId,
    sectionIndex: index,
    humanTaskId: 'section-' + intentKey(run.scope, index, kind, batch, revision),
    ...(kind === 'skeleton' && { unitSlug: solo }),
  };
  const options =
    kind === 'ladder'
      ? { unitPlan, sectionStages, skeletonTaskId }
      : kind === 'batch'
        ? { unitPlan, batchIndex: batch, revision }
        : { unitPlan, sectionStages, revision };
  const prompt =
    kind === 'ladder'
      ? 'Choose the approval mode for the remaining units'
      : kind === 'skeleton'
        ? 'Review walking skeleton ' + solo
        : 'Review unit batch ' + (batch + 1);
  return { review: { kind, task, options, prompt } };
}

export function createIntentSections({
  read,
  put,
  clock,
  saveMeta,
  loadCursor,
  inspect,
  claim,
  finish,
  advance,
  archiveStageOutputs,
  ids,
}) {
  async function promote(context) {
    const { db, meta, run, row } = context;
    const source = await dagSource(context);
    if (!source) return false;
    if (run.dag?.callback === run.callback) return isDeepStrictEqual(run.dag.source, source);
    const plan = buildUnitPlanRow({
      executionId: meta.executionId,
      units: source.units,
      batches: source.batches,
      sourceArtifactId: source.id,
      producedByStageInstanceId: row.stageInstanceId,
      walkingSkeleton: effectiveSkeleton(source),
      now: clock(),
    });
    run.dag = { callback: run.callback, source, plan };
    await put(db, plan);
    await put(db, run);
    return true;
  }

  async function unit(context, lane, state, fields = {}) {
    const {
      run,
      db,
      meta: { executionId },
    } = context;
    const index = run.section.index;
    const row = await read(executionId, unitKey(executionId, index, lane.slug).sk, db);
    if (!row || row.state !== lane.state || row.orchestratorRunId !== run.scope.orchestratorRunId)
      throw conditionalFailure('Lane changed');
    lane.state = state;
    return put(db, {
      ...row,
      ...fields,
      state,
      updatedAt: clock(),
      ...executionTypeStateIndex({
        executionId,
        type: 'UNIT',
        state,
        id: unitLaneId(index, lane.slug),
      }),
    });
  }

  async function enter(context) {
    const { db, meta, run } = context;
    const { executionId } = meta;
    const first = run.plan.stages[run.index];
    const index = first.parallelSection;
    const stages = run.plan.stages.filter((s) => s.parallelSection === index);
    const plan = run.dag.plan;
    const lanes = [];
    for (const [batchIndex, wave] of plan.batches.entries()) {
      for (const slug of wave) {
        const definition = plan.units.find((u) => u.slug === slug);
        lanes.push({ ...definition, batchIndex, state: 'PENDING' });
        await put(db, {
          ...buildUnitRow({
            executionId,
            sectionIndex: index,
            ...definition,
            batchIndex,
            now: clock(),
          }),
          orchestratorRunId: meta.orchestratorRunId,
        });
      }
    }
    const solo = skeletonCeremonyDisabled(stages) ? null : plan.walkingSkeleton;
    run.section = {
      index,
      first: run.index,
      last: run.plan.stages.findLastIndex((s) => s.parallelSection === index),
      lanes,
      solo,
      batch: 0,
      revision: 0,
      base: run.checkpoint,
    };
    delete run.callback;
    await put(db, plan);
    await put(db, run);
    await saveMeta(db, {
      ...meta,
      status: 'RUNNING',
      currentStage: first.stageId,
      currentPhase: first.phase,
      orchestratorStartedAt: meta.orchestratorStartedAt ?? clock(),
      constructionAutonomyMode: null,
    });
    return running;
  }

  async function startStage(context) {
    const { db, run, meta, cursor } = context;
    const { section } = run;
    delete cursor.validationGateId;
    cursor.round = 0;
    while (cursor.index <= section.last) {
      const template = run.plan.stages[cursor.index];
      if (!unitStageSkipReason(template, cursor, run.dag.plan.skipMatrix)) return claim(context);
      const stage = stageFor(run, cursor);
      const prior = await read(meta.executionId, 'STAGE#' + stage.stageInstanceId, db);
      if (
        prior &&
        (prior.state !== 'PENDING' || prior.orchestratorRunId !== meta.orchestratorRunId)
      )
        throw conditionalFailure();
      await put(db, {
        ...buildStageRow({
          ...stage,
          executionId: meta.executionId,
          attempt: prior?.attempt ?? run.resetAttempts?.[stage.stageInstanceId] ?? 0,
          state: 'SKIPPED',
          now: clock(),
        }),
        orchestratorRunId: meta.orchestratorRunId,
      });
      cursor.index++;
    }
    await unit(context, cursor, 'MERGING');
    await put(db, run);
    return running;
  }

  async function failed(context, reason) {
    const { run, cursor, db } = context;
    if (cursor?.slug) {
      const failedStage =
        run.plan.stages[Math.min(cursor.index ?? run.section.first, run.section.last)];
      context.meta = {
        ...context.meta,
        currentStage: failedStage.stageId,
        currentPhase: failedStage.phase,
      };
      await unit(context, cursor, 'FAILED', { failureReason: reason });
      for (const lane of run.section.lanes) {
        const blocked = lane.dependsOn.find((slug) =>
          run.section.lanes.some((l) => l.slug === slug && ['FAILED', 'BLOCKED'].includes(l.state)),
        );
        if (blocked && lane.state === 'PENDING')
          await unit(context, lane, 'BLOCKED', { blockedOn: blocked });
      }
      await put(db, run);
    }
    return finish(context, 'FAILED', reason);
  }

  async function schedule(context) {
    const { db, run, meta } = context;
    const section = run.section;
    const { lanes, solo, index } = section;
    const plan = await read(meta.executionId, 'UNITPLAN', db);
    const expected = section.plan ?? run.dag.plan;
    if (!isDeepStrictEqual(plan, expected)) {
      // The ladder activity records its choice before the next controller
      // transaction. A lost reply must resume exactly that saved decision.
      const action = review(context, 'ladder', expected);
      if (plan?.autonomyDecision?.humanTaskId !== action.review.task.humanTaskId || section.plan)
        throw conditionalFailure('Unit plan changed');
      return action;
    }
    if (section.merging) return { merge: section.merging };
    const skeleton = solo && !section.skeletonTaskId;
    if (!skeleton && !section.plan && (!solo || lanes.length > 1))
      return review(context, 'ladder', plan);

    const gated = plan.autonomyMode === 'gated';
    const group = lanes.filter((l) =>
      skeleton ? l.slug === solo : l.slug !== solo && (!gated || l.batchIndex === section.batch),
    );
    const active = group.filter((l) => l.state === 'RUNNING');
    let parked = 0;
    // Skip parked lanes entirely until their own answer is committed.
    for (const cursor of active) {
      const child = await loadCursor(context, cursor);
      const { row } = child;
      if (!row.callbackClosed && cursor.dispatched) continue;
      const id = row.pendingHumanTaskId ?? 'validation-' + intentKey(run.scope, cursor.callback);
      if (
        row.callbackClosed &&
        (await read(meta.executionId, 'HUMAN#' + id, db))?.status === 'pending'
      ) {
        parked++;
        continue;
      }
      return inspect(child);
    }
    const ready = group.find(
      (l) =>
        l.state === 'PENDING' &&
        l.dependsOn.every((slug) => lanes.some((d) => d.slug === slug && d.state === 'MERGED')),
    );
    if (ready && (!meta.maxParallelUnits || active.length < meta.maxParallelUnits)) {
      const prefix = run.prefixes?.find((p) => p.slug === ready.slug);
      if (prefix) {
        section.merging = {
          ...prefix,
          restore: true,
          scope: run.scope,
          sectionIndex: index,
          unitSlug: ready.slug,
          head: run.checkpoint,
          dispatchId: intentKey(
            run.scope,
            'restore',
            index,
            ready.slug,
            section.revision,
            run.checkpoint.dispatchId,
            prefix.lane.dispatchId,
          ),
          repos: [],
        };
        await put(db, run);
        return { merge: section.merging };
      }
      await unit(context, ready, 'RUNNING', { startedAt: clock() });
      Object.assign(ready, {
        index: section.first,
        base: run.checkpoint,
        checkpoint: run.checkpoint,
      });
      return startStage({ ...context, cursor: ready });
    }
    const next = group.find((l) => l.state === 'MERGING');
    if (next) {
      const dispatchId = intentKey(
        run.scope,
        'join',
        index,
        next.slug,
        section.revision,
        run.checkpoint?.dispatchId ?? null,
        next.checkpoint?.dispatchId ?? null,
      );
      section.merging = {
        scope: run.scope,
        sectionIndex: index,
        unitSlug: next.slug,
        base: next.base,
        head: run.checkpoint,
        lane: next.checkpoint,
        dispatchId,
        repos: meta.repos ?? [],
        ...(run.github && { hostedGitHub: true }),
      };
      await put(db, run);
      return { merge: section.merging };
    }
    if (active.length) {
      // META stays RUNNING so each answer can resume independently. Advertise
      // a safe restart only once every outstanding callback has closed.
      if (parked === active.length && !meta.hostedLanesParked)
        await saveMeta(db, { ...meta, hostedLanesParked: true });
      return waiting;
    }
    if (group.some((l) => l.state !== 'MERGED'))
      throw conditionalFailure('Unresolved lane prerequisites');
    if (skeleton) return review(context, 'skeleton', plan);
    if (gated && section.batch < plan.batches.length) {
      if (group.length) return review(context, 'batch', plan);
      section.batch++;
      await put(db, run);
      return running;
    }
    if (lanes.some((l) => l.state !== 'MERGED')) throw conditionalFailure();
    run.joins ??= {};
    run.joins[index] = { checkpoint: run.checkpoint, base: section.base };
    run.index = section.last;
    delete run.prefixes;
    delete run.section;
    await put(db, run);
    return advance(context);
  }

  async function integrate(context, input, result, published = false) {
    const { run, db, meta } = context;
    await checkEditWindow(db, meta);
    const lane = run.section?.lanes.find((l) => l.slug === input.unitSlug);
    if (
      !lane ||
      run.section.index !== input.sectionIndex ||
      lane.state !== (input.restore ? 'PENDING' : 'MERGING') ||
      run.section.merging?.dispatchId !== input.dispatchId ||
      !isDeepStrictEqual(input.head, run.checkpoint) ||
      (!input.restore && !isDeepStrictEqual(input.lane, lane.checkpoint))
    )
      return running;
    const { integrationResults, checkpoint } = result ?? {};
    if (
      run.github &&
      !input.restore &&
      !published &&
      result?.ok &&
      checkpoint?.dispatchId === input.dispatchId
    )
      return beginGitPublication(context, checkpoint, put, clock);
    const verified = unitCompletion(
      {
        meta,
        unitPlan: run.dag.plan,
        units: [{ ...lane, sectionIndex: input.sectionIndex, state: 'MERGED', integrationResults }],
      },
      [input.sectionIndex],
    );
    if (
      !result?.ok ||
      (!input.restore && verified.integrated !== 1) ||
      (run.workerProfile && (!checkpoint?.ref || checkpoint.dispatchId !== input.dispatchId))
    )
      return failed({ ...context, cursor: lane }, 'Lane integration incomplete');
    delete run.section.merging;
    if (input.restore) {
      await unit(context, lane, 'RUNNING', { startedAt: clock() });
      Object.assign(lane, { index: run.section.first, base: run.checkpoint, checkpoint });
      return startStage({ ...context, cursor: lane });
    }
    if (checkpoint) run.checkpoint = checkpoint;
    await unit(context, lane, 'MERGED', { integrationResults, mergedAt: clock() });
    await put(db, run);
    return running;
  }

  async function revise(context, gate) {
    const { db, run, meta } = context;
    const { section } = run;
    const lanes = section.lanes.filter((l) => gate.detail.unitSlugs.includes(l.slug));
    const restartId = ids();
    const rows = [];
    for (const lane of lanes) {
      for (let index = section.first; index <= section.last; index++) {
        const stage = stageFor(run, { ...lane, index });
        const row = await read(meta.executionId, 'STAGE#' + stage.stageInstanceId, db);
        if (!row || row.orchestratorRunId !== meta.orchestratorRunId) throw conditionalFailure();
        rows.push(row);
      }
    }
    await archiveStageOutputs(db, run.scope, {
      stageInstanceIds: rows.map((r) => r.stageInstanceId),
      restartId,
      reason: 'Section revision',
      actor: gate.answeredBy,
    });
    for (const prior of rows) await resetStage(db, put, run.scope, prior, restartId, clock());
    if (await refreshAnswerFiles(db, meta)) await saveMeta(db, meta);
    for (const lane of lanes) {
      await unit(context, lane, 'PENDING', {
        mergedAt: null,
        integrationResults: [],
        startedAt: null,
      });
      delete lane.callback;
      const message = gate.answer?.freeText ?? gate.answer?.feedback ?? gate.answer?.reason;
      lane.feedback = typeof message === 'string' ? message.slice(0, 16384) : null;
    }
    run.checkpoint = section.batchBase ?? section.base;
  }

  async function reviewed(context, action, gate) {
    const { run, db, meta } = context;
    const { kind, task } = action;
    const section = run.section;
    if (
      !section ||
      section.index !== task.sectionIndex ||
      (kind === 'skeleton' && section.skeletonTaskId) ||
      (kind === 'ladder' && section.plan) ||
      review(context, kind, action.options.unitPlan).review.task.humanTaskId !== task.humanTaskId
    )
      return running;
    await checkEditWindow(db, meta);
    if (meta.status !== 'RUNNING' || !gate.callbackConsumedAt) throw conditionalFailure();
    if (kind === 'ladder') {
      const plan = await read(meta.executionId, 'UNITPLAN', db);
      if (plan.autonomyDecision?.humanTaskId !== gate.humanTaskId) throw conditionalFailure();
      section.plan = plan;
    } else if (offeredValidationChoice(gate) === 'request-changes') {
      await revise(context, gate);
      section.revision++;
    } else {
      if (kind === 'skeleton') section.skeletonTaskId = task.humanTaskId;
      else section.batch++;
      section.revision = 0;
      section.batchBase = run.checkpoint;
    }
    await put(db, run);
    return running;
  }
  return { promote, enter, schedule, startStage, failed, integrate, reviewed };
}
