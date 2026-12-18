import { observe, resumeTrace, traceFields, timeOnCommit } from '../telemetry.js';
import { cleanupGateDrafts, retireGateDraft } from './gate-documents.js';
import { createIntentFiles } from './intent-files.js';
import { createIntentDelivery } from './intent-delivery.js';
import { createIntentSections } from './intent-sections.js';
import { supportedCheckProfile } from '../intent-checks.js';
import { beginGitPublication, createGitProgress } from './intent-github.js';
import { bindIntentGitHub, intentGitBranch } from '../intent-github.js';
import { cursorFor, stageFor, sameLane } from './intent-cursor.js';
import { isCodeGenerationStage } from '../../stage-loopback.js';
import { isDeepStrictEqual } from 'node:util';
import { buildStageRow, buildEventRow, executionTypeStateIndex } from '../../v2-process-keys.js';
import {
  PlatformError,
  conditionalFailure,
  requireFields,
  requireIdentifier,
} from '../contracts.js';
import { intentKey, intentScope, intentSignalId, loadIntentPlan } from '../intent-workflow.js';
import { requireSpaceAccess } from './access.js';
import { requireActiveIntentRelease } from './intent-drain.js';
import { createIntentDrafts } from './intent-drafts.js';
import { createIntentLifecycle } from './intent-lifecycle.js';
import { captureIntentCopilot } from './intent-copilot.js';
import { createIntentJobs, dispatchFor } from './intent-jobs.js';
import { transaction } from './database.js';
import { checkEditWindow } from './quorum-state.js';
import { prepareValidation } from './validation-evidence.js';

const terminal = ['CANCELLED', 'FAILED', 'SUCCEEDED'];
const running = { state: 'RUNNING' };
const waiting = { state: 'WAITING' };
const key = (scope) => 'INTENT#' + scope.orchestratorRunId;

async function signal(db, scope, name, callback) {
  await db.query(
    'INSERT INTO workflow_outbox(id,execution_id,run_id,signal_name,payload) VALUES($1,$2,$3,$4,$5)',
    [
      intentSignalId(scope, name, callback),
      scope.intentId,
      scope.orchestratorRunId,
      name,
      { runId: scope.orchestratorRunId },
    ],
  );
}

// Only a trusted controller can schedule a run, acknowledge a dispatch or
// report its completion. The worker's stage row alone never advances the plan.
export function createIntentWorkflowRepository({
  issueSource,
  blobs,
  binding,
  roles,
  archiveStageOutputs,
  insertExecution,
  inventory,
  intentLaunch,
  pool,
  library,
  clock,
  ids,
  lock,
  read,
  put,
  saveMeta,
}) {
  async function load(db, scope) {
    const meta = await lock(db, scope.intentId);
    if (
      meta.projectId !== scope.projectId ||
      meta.intentId !== scope.intentId ||
      meta.executionId !== scope.intentId
    )
      throw conditionalFailure();
    const run = await read(scope.intentId, key(scope), db);
    if (run && !isDeepStrictEqual(run.scope, scope))
      throw conditionalFailure('Intent route changed');
    return { meta, run };
  }

  const drafts =
    intentLaunch &&
    createIntentDrafts({
      issueSource,
      intentLaunch,
      pool,
      binding,
      library,
      ids,
      clock,
      lock,
      insertExecution,
      saveMeta,
    });
  const files =
    blobs &&
    createIntentFiles({
      drafts,
      library,
      roles,
      pool,
      blobs,
      issues: intentLaunch?.issues,
      source: issueSource.source,
      lock,
      read,
      put,
      saveMeta,
      clock,
      ids,
    });
  const delivery = createIntentDelivery({ pool, binding, load, read, put, ids, clock });

  async function schedule(input) {
    const scope = intentScope(input);
    const before = await transaction(pool, async (db) => {
      const { meta, run } = await load(db, scope);
      if (meta.orchestratorRunId !== scope.orchestratorRunId) throw conditionalFailure();
      if (run) return null;
      if (meta.status !== 'CREATED' || meta.pendingHumanTaskId) throw conditionalFailure();
      return meta;
    });
    if (!before) return scope;
    // Catalog reads can use other connections. Recheck the snapshot under
    // the execution lock before committing the plan and its start together.
    const plan = await loadIntentPlan(library, before);
    if (intentLaunch?.github && before.repos?.length)
      plan.github = bindIntentGitHub(before, intentLaunch.github);
    return transaction(pool, async (db) => {
      const { meta, run } = await load(db, scope);
      if (meta.orchestratorRunId !== scope.orchestratorRunId) throw conditionalFailure();
      if (run) return scope;
      if (!isDeepStrictEqual(meta, before)) throw conditionalFailure();
      await enqueue(db, scope, meta, plan);
      return scope;
    });
  }

  async function enqueue(db, scope, meta, plan, launchClientId, restart) {
    await checkEditWindow(db, meta);
    if (!restart) {
      const existing = await db.query(
        "SELECT 1 FROM process_records WHERE execution_id=$1 AND record_key LIKE 'STAGE#%' LIMIT 1",
        [scope.intentId],
      );
      if (existing.rowCount) throw conditionalFailure('Only new intents can start');
    }
    if (!restart && meta.agentCli === 'copilot' && plan.stages.some(isCodeGenerationStage)) {
      if (!plan.github?.length)
        throw new PlatformError(
          'UNSUPPORTED_INTENT_PLAN',
          'Code generation requires an approved GitHub repository',
          409,
        );
      if (plan.github.some((b) => !supportedCheckProfile(b.checks)))
        throw new PlatformError(
          'UNSUPPORTED_INTENT_PLAN',
          'Code generation requires an approved build and test profile for every repository',
          409,
        );
      plan.githubWorkspace = 1;
    }
    if (launchClientId && files) meta.gateAttachmentsRunId = scope.orchestratorRunId;
    if (!restart && meta.attachments?.length) {
      if (!files) throw conditionalFailure();
      await files.capture(db, meta, plan);
    }
    if (!restart && meta.source) await issueSource.capture(db, meta, plan);
    const copilot =
      meta.agentCli === 'copilot'
        ? await captureIntentCopilot(db, meta, Date.parse(clock()), { launchClientId })
        : undefined;
    try {
      await put(
        db,
        {
          executionId: scope.intentId,
          sk: key(scope),
          enqueuedAt: clock(),
          ...traceFields(),
          scope,
          plan: plan.github && !restart ? { ...plan, githubDelivery: 1 } : plan,
          index: 0,
          round: 0,
          copilot,
          ...(plan.github && { github: {} }),
          ...restart,
        },
        true,
      );
    } catch (error) {
      if (error.code === 'AI503')
        throw new PlatformError(
          'INTENT_DRAINING',
          'Intent admission is closed for maintenance',
          503,
        );
      throw error;
    }
    await signal(db, scope, 'intent-start');
    return copilot;
  }

  // Only a fresh, configured draft can acquire a run. Never let the
  // request select a run ID, task hub, connection, model or starter.
  async function start({ projectId, intentId, userId, input }) {
    requireFields(input, ['agentCli', 'ifDraftRevision']);
    if (input.agentCli !== 'copilot')
      throw new PlatformError('agent_cli_required', 'Select Copilot to start a hosted intent');
    const inspectDraft = async (db) => {
      await requireSpaceAccess(db, projectId, userId, 'write');
      const meta = await lock(db, intentId);
      if (
        meta.projectId !== projectId ||
        meta.intentId !== intentId ||
        meta.executionId !== intentId
      )
        throw new PlatformError('INTENT_NOT_FOUND', 'Intent not found in this space', 404);
      if (
        meta.configurationPending ||
        !meta.methodologyRelease ||
        meta.methodologyReleaseTest ||
        meta.intentRoute !== intentLaunch.route ||
        meta.intentOAuthClientId !== intentLaunch.oauthClientId
      )
        throw new PlatformError(
          'intent_configuration_required',
          'Configure this intent for the current host',
          409,
        );
      if (!Number.isSafeInteger(input.ifDraftRevision) || input.ifDraftRevision < 0)
        throw new PlatformError(
          'edit_precondition_required',
          'Read the draft before starting',
          428,
        );
      if (input.ifDraftRevision !== meta.draftRevision)
        throw conditionalFailure('Draft changed before start');
      if (meta.status !== 'DRAFT') {
        if (
          ['CREATED', 'RUNNING', 'WAITING'].includes(meta.status) &&
          meta.startedBy === userId &&
          meta.orchestratorRunId &&
          meta.agentCli === 'copilot'
        ) {
          const scope = intentScope({
            projectId,
            intentId,
            orchestratorRunId: meta.orchestratorRunId,
            route: intentLaunch.route,
          });
          const run = await read(intentId, key(scope), db);
          if (isDeepStrictEqual(run?.scope, scope)) return { existing: meta };
        }
        throw conditionalFailure('Intent has already started');
      }
      if (
        meta.orchestratorRunId ||
        meta.pendingHumanTaskId ||
        meta.credentialBinding ||
        meta.pendingAttachmentUploads?.length
      )
        throw conditionalFailure();
      await files?.requireSettled(db, meta);
      if (!meta.prompt?.trim())
        throw new PlatformError('INTENT_PROMPT_REQUIRED', 'Provide a prompt before starting');
      return { draft: meta };
    };
    const before = await transaction(pool, inspectDraft);
    if (before.existing) return before.existing;
    const plan = await loadIntentPlan(library, before.draft);
    if (before.draft.repos?.length)
      plan.github = bindIntentGitHub(before.draft, intentLaunch.github);
    const scope = intentScope({
      projectId,
      intentId,
      orchestratorRunId: ids(),
      route: intentLaunch.route,
    });
    return transaction(pool, async (db) => {
      const { draft, existing } = await inspectDraft(db);
      if (existing) return existing;
      if (!isDeepStrictEqual(draft, before.draft))
        throw conditionalFailure('Draft changed before start');
      await requireActiveIntentRelease(db, intentLaunch.releaseSha256);
      const meta = {
        ...draft,
        status: 'CREATED',
        draftCreatorId: draft.startedBy,
        startedBy: userId,
        orchestratorRunId: scope.orchestratorRunId,
        agentCli: 'copilot',
        intentReleaseSha256: intentLaunch.releaseSha256,
        ...(plan.github && {
          branch: intentGitBranch(scope),
          baseBranch: plan.github[0].baseBranch,
          baseBranches: Object.fromEntries(plan.github.map((b) => [b.repo, b.baseBranch])),
        }),
      };
      const copilot = await enqueue(db, scope, meta, plan, intentLaunch.oauthClientId);
      meta.credentialBinding = copilot.binding;
      await inventory(db, meta);
      return saveMeta(db, meta);
    });
  }

  // One execution lock serializes callbacks, gate actions and cursor changes.
  // A superseded host can finish its own history but cannot touch its successor.
  const current = (scope, work, callback) =>
    transaction(pool, async (db) => {
      const { meta, run } = await load(db, scope);
      if (!run) throw conditionalFailure();
      resumeTrace(run);
      if (meta.orchestratorRunId !== scope.orchestratorRunId) return { state: 'SUPERSEDED' };
      if (terminal.includes(meta.status)) return { state: meta.status };
      const context = { db, meta, run };
      if (
        !callback &&
        (run.section || (!run.callback && run.plan.stages[run.index]?.parallelSection != null))
      )
        return work(context);
      const cursor = cursorFor(run, callback);
      if (!cursor) return running;
      return work(await loadCursor(context, cursor));
    });

  async function loadCursor(context, cursor) {
    const { db, run } = context;
    const { scope } = run;
    const stage = stageFor(run, cursor);
    const row = await read(scope.intentId, 'STAGE#' + stage.stageInstanceId, db);
    if (
      cursor.callback &&
      (row?.stageCallbackId !== cursor.callback ||
        row.orchestratorRunId !== scope.orchestratorRunId ||
        row.attempt !== (cursor.attempt ?? 0) ||
        row.stageId !== stage.stageId ||
        row.stageInstanceId !== stage.stageInstanceId ||
        !sameLane(stage, row))
    )
      throw conditionalFailure('Intent stage changed');
    return { ...context, cursor, stage, row };
  }

  async function claim({ db, meta, run, cursor = run }, previous, resumeHumanTaskId) {
    const stage = stageFor(run, cursor);
    const { stageId, stageInstanceId, phase } = stage;
    const { executionId, orchestratorRunId } = meta;
    const callback = ids();
    // Reset rows are installed by the rewind transaction. Only its own
    // controller may claim them, once, with a fresh callback.
    const reset =
      !previous && (run.predecessor || cursor.slug)
        ? await read(executionId, 'STAGE#' + stageInstanceId, db)
        : null;
    if (
      reset &&
      (reset.state !== 'PENDING' ||
        reset.stageCallbackId ||
        reset.orchestratorRunId !== orchestratorRunId ||
        reset.stageId !== stageId ||
        !sameLane(stage, reset) ||
        !Number.isSafeInteger(reset.attempt) ||
        reset.attempt < 1)
    )
      throw conditionalFailure();
    const row =
      previous ??
      reset ??
      buildStageRow({
        executionId,
        stageId,
        stageInstanceId,
        phase,
        attempt: run.resetAttempts?.[stageInstanceId] ?? 0,
        unitSlug: stage.unitSlug,
        sectionIndex: stage.sectionIndex,
        now: clock(),
      });
    // A revision needs fresh worker success. Keep the same attempt,
    // conversation and wait accounting, but clear the previous outcome.
    if (row.state === 'SUCCEEDED')
      Object.assign(row, {
        state: 'PENDING',
        completedAt: null,
        ...executionTypeStateIndex({
          executionId,
          type: 'STAGE',
          state: 'PENDING',
          id: stageInstanceId,
        }),
      });
    await put(
      db,
      { ...row, orchestratorRunId, stageCallbackId: callback, callbackClosed: false },
      !previous && !reset,
    );
    Object.assign(cursor, { callback, attempt: row.attempt, resumeHumanTaskId, dispatched: false });
    await put(db, run);
    if (cursor.slug) return running;
    await saveMeta(db, {
      ...meta,
      status: 'RUNNING',
      orchestratorStartedAt: meta.orchestratorStartedAt ?? clock(),
      currentStage: stageId,
      currentPhase: phase,
    });
    return running;
  }

  // The private dispatcher submits only verified final outcomes. Close the
  // callback in the same transaction as its wake, before gate evaluation.
  async function completeStage(input, result, receipt) {
    const scope = intentScope(input);
    requireFields(result, [
      'stageInstanceId',
      'stageCallbackId',
      'state',
      'reviewVerdict',
      'ensembleEvidence',
      'changedInputs',
    ]);
    const callback = requireIdentifier(result.stageCallbackId, 'stageCallbackId');
    return transaction(pool, async (db) => {
      const { meta, run } = await load(db, scope);
      const cursor = cursorFor(run, callback);
      const sk = 'INTENT_RESULT#' + intentKey(scope, callback);
      const saved = await read(scope.intentId, sk, db);
      if (!receipt && saved && isDeepStrictEqual(saved.result, result)) return { accepted: true };
      if (
        saved ||
        Boolean(run?.workerProfile) !== Boolean(receipt) ||
        !run ||
        meta.orchestratorRunId !== scope.orchestratorRunId ||
        !['RUNNING', 'WAITING'].includes(meta.status) ||
        cursor?.callback !== callback ||
        result.stageInstanceId !== stageFor(run, cursor).stageInstanceId ||
        !['SUCCEEDED', 'FAILED', 'WAITING_FOR_HUMAN'].includes(result.state)
      )
        throw conditionalFailure();
      const row = await read(scope.intentId, 'STAGE#' + result.stageInstanceId, db);
      const parked = result.state === 'WAITING_FOR_HUMAN';
      if (
        row?.stageCallbackId !== callback ||
        row.orchestratorRunId !== meta.orchestratorRunId ||
        row.attempt !== (cursor.attempt ?? 0) ||
        !sameLane(row, stageFor(run, cursor)) ||
        row.state !== result.state ||
        row.callbackClosed ||
        (parked
          ? !row.pendingHumanTaskId ||
            (cursor.slug
              ? meta.status !== 'RUNNING' || meta.pendingHumanTaskId
              : meta.status !== 'WAITING' || meta.pendingHumanTaskId !== row.pendingHumanTaskId)
          : meta.status !== 'RUNNING' || row.pendingHumanTaskId || meta.pendingHumanTaskId)
      )
        throw conditionalFailure();
      if (receipt) await seal(db, run, cursor, row, receipt);
      await put(db, { ...row, callbackClosed: true });
      await put(db, { executionId: scope.intentId, sk, result }, true);
      await signal(db, scope, 'intent-stage-completed', callback);
      return { accepted: true };
    });
  }

  async function finish(context, status, failureReason) {
    const { db, meta, actor, run } = context;
    if (status === 'FAILED' && (run.section || meta.pendingHumanTaskId))
      await retireGate(context, 'execution-failed');
    const now = clock();
    if (status === 'SUCCEEDED' && run.plan.githubDelivery === 1) await delivery.begin(db, run);
    const saved = await saveMeta(db, {
      ...meta,
      status,
      pendingHumanTaskId: null,
      ...(meta.hostedLanesParked && { hostedLanesParked: false }),
      ...(meta.hostedGitRecovery && { hostedGitRecovery: null }),
      completedAt: now,
      failureReason: failureReason ?? null,
    });
    await put(
      db,
      buildEventRow({
        executionId: meta.executionId,
        eventId: ids(),
        now,
        type: 'v2.execution.' + status.toLowerCase(),
        actor: actor ?? 'orchestrator',
        summary:
          failureReason ?? (status === 'CANCELLED' ? 'Workflow cancelled' : 'Workflow completed'),
      }),
      true,
    );
    // A failed run may subsequently be cancelled without another execution.
    if (!terminal.includes(meta.status)) timeOnCommit(db, 'intent', status, run.enqueuedAt, now);
    return actor ? saved : { state: status };
  }

  // Retire only an unanswered task. An answer which won the lock stays in
  // history, but it can no longer approve work or replace the callback.
  function cancel(input) {
    const scope = intentScope(input);
    return current(scope, (context) => abort(context, 'CANCELLED'));
  }
  async function retireGate({ db, meta, stage, run }, supersededBy) {
    const { executionId, pendingHumanTaskId: id } = meta;
    const supersededAt = clock();
    if (run.section) {
      const pending = await db.query(
        "SELECT data FROM process_records WHERE execution_id=$1 AND record_key LIKE 'HUMAN#%' AND data->>'orchestratorRunId'=$2 AND data->>'status'='pending'",
        [executionId, run.scope.orchestratorRunId],
      );
      for (const { data: gate } of pending.rows)
        await put(db, {
          ...(await retireGateDraft(db, meta, gate, supersededAt)),
          status: 'superseded',
          supersededAt,
          supersededBy,
          ...executionTypeStateIndex({
            executionId,
            type: 'HUMAN',
            state: 'superseded',
            id: gate.humanTaskId,
          }),
        });
      return;
    }
    if (id) {
      const gate = await read(executionId, 'HUMAN#' + id, db);
      if (
        gate?.orchestratorRunId !== run.scope.orchestratorRunId ||
        gate.stageInstanceId !== stage.stageInstanceId ||
        (gate.stageCallbackId && gate.stageCallbackId !== run.callback)
      )
        throw conditionalFailure();
      if (gate.status === 'pending')
        await put(db, {
          ...(await retireGateDraft(db, meta, gate, supersededAt)),
          status: 'superseded',
          supersededAt,
          supersededBy,
          ...executionTypeStateIndex({ executionId, type: 'HUMAN', state: 'superseded', id }),
        });
    }
  }
  async function abort(context, status) {
    const { meta, run, db } = context;
    const { scope } = run;
    if (
      !['CREATED', 'RUNNING', 'WAITING'].includes(meta.status) &&
      !(status === 'CANCELLED' && meta.status === 'FAILED')
    )
      throw conditionalFailure();
    if (status === 'CANCELLED') {
      await retireGate(context, 'cancel');
      await signal(db, scope, 'intent-cancelled');
    } else
      await signal(db, scope, 'intent-stage-completed', context.cursor?.callback ?? run.callback);
    if (status === 'FAILED' && context.cursor?.slug)
      return sections.failed(context, 'Isolated worker failed or timed out');
    return finish(
      context,
      status,
      status === 'FAILED' ? 'Isolated worker failed or timed out' : undefined,
    );
  }

  async function inspect(context) {
    const { db, meta, run, cursor, row, stage } = context;
    if (run.github && (!run.github.seed || run.github.pending)) return gitProgress.inspect(context);
    await checkEditWindow(db, meta);
    const { executionId, orchestratorRunId } = meta;
    if (!cursor) return run.section ? sections.schedule(context) : sections.enter(context);
    if (!cursor.callback) {
      if (meta.status !== 'CREATED') throw conditionalFailure();
      if (!run.predecessor)
        for (const skipped of run.plan.skippedStages)
          await put(
            db,
            buildStageRow({ ...skipped, executionId, state: 'SKIPPED', now: clock() }),
            true,
          );
      return claim(context);
    }
    if (!['RUNNING', 'WAITING'].includes(meta.status)) throw conditionalFailure();
    const { stageInstanceId } = stage;
    if (!row.callbackClosed)
      return cursor.dispatched ? waiting : { dispatch: dispatchFor(run, stage, cursor) };
    if (row.state === 'FAILED') return sections.failed(context, 'Stage failed');
    const task = {
      executionId,
      projectId: meta.projectId,
      intentId: meta.intentId,
      orchestratorRunId,
      stageInstanceId,
      ...(cursor.slug && { unitSlug: cursor.slug, sectionIndex: stage.sectionIndex }),
    };
    if (row.state === 'WAITING_FOR_HUMAN')
      return {
        question: {
          ...task,
          humanTaskId: row.pendingHumanTaskId,
          stageCallbackId: cursor.callback,
        },
      };
    if (row.state !== 'SUCCEEDED') throw conditionalFailure();
    const { result } = await read(
      executionId,
      'INTENT_RESULT#' + intentKey(run.scope, cursor.callback),
      db,
    );
    const validation = {
      stageCallbackId: cursor.callback,
      validationRound: cursor.round,
      policy: stage.policy ?? {},
      outputArtifacts: stage.outputArtifacts,
      sensors: stage.sensors,
      reviewVerdict: result.reviewVerdict ?? null,
      ensembleEvidence: result.ensembleEvidence ?? null,
      changedInputs: result.changedInputs ?? [],
    };
    if (stage.stageId === run.plan.unitProducerId && !(await sections.promote(context)))
      return finish(context, 'FAILED', 'Missing, changed or invalid unit dependency plan');
    if (stage.humanValidation === 'required' && run.plan.github?.some((b) => b.checks)) {
      const action = await gitProgress.review(context);
      if (action) return action;
    }
    if (stage.humanValidation === 'required')
      return {
        gate: {
          ...task,
          humanTaskId: 'validation-' + intentKey(run.scope, cursor.callback),
          attempt: row.attempt,
        },
        validation,
        nextStageId: run.plan.stages[cursor.index + 1]?.stageId ?? null,
        stageId: stage.stageId,
      };
    if (meta.status !== 'RUNNING' || meta.pendingHumanTaskId) throw conditionalFailure();
    return checkCompletion(context, { ...task, attempt: row.attempt, validation });
  }

  async function checkCompletion(context, input, gateError) {
    const { db, row } = context;
    let evidence;
    try {
      evidence = await prepareValidation(db, input, row);
    } catch (error) {
      // Closed callbacks cannot supply missing evidence on a later retry.
      if (error.code !== 'CONDITION_FAILED') throw error;
      return sections.failed(context, 'Stage evidence did not satisfy the pinned checks');
    }
    // An unrelated gate conflict must never turn into automatic approval.
    if (gateError) throw gateError;
    if (evidence.findings.some((f) => f.severity === 'blocking'))
      return sections.failed(context, 'Stage preconditions blocked completion');
    return advance(context);
  }

  async function advance(context, published = false) {
    const { run, cursor, stage } = context;
    if (cursor?.slug) {
      cursor.index++;
      return sections.startStage(context);
    }
    if (stage && stage.stageId === run.plan.unitProducerId && !(await sections.promote(context)))
      return finish(context, 'FAILED', 'Reviewed unit dependency plan changed');
    if (stage && run.github && !published)
      return beginGitPublication(context, run.checkpoint, put, clock);
    run.index++;
    run.round = 0;
    delete run.validationGateId;
    if (run.index === run.plan.stages.length) return finish(context, 'SUCCEEDED');
    return run.plan.stages[run.index].parallelSection != null
      ? sections.enter(context)
      : claim(context);
  }

  const sections = createIntentSections({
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
  });

  const gitProgress = createGitProgress({
    current,
    read,
    put,
    saveMeta,
    clock,
    ids,
    advance,
    sections,
  });

  async function step(input, { activities, dispatch }) {
    const scope = intentScope(input);
    const action = await current(scope, inspect);
    if (action.state) return action;
    if (action.git)
      return observe('intent.repository', () => gitProgress.execute(action, dispatch));
    if (action.merge) {
      const result = dispatch.integrate
        ? await observe('intent.merge', () => dispatch.integrate(action.merge))
        : { ok: !action.merge.lane && !action.merge.repos.length, integrationResults: [] };
      return current(scope, (context) => sections.integrate(context, action.merge, result));
    }
    if (action.review) {
      const { task, prompt, kind, options } = action.review;
      if (!(await read(scope.intentId, 'HUMAN#' + task.humanTaskId)))
        await activities.openEngineGate({ ...task, kind: 'approval', prompt, [kind]: options });
      const answer = await activities.resumeHumanTask(task);
      if (answer.pending) return waiting;
      return current(scope, (context) => sections.reviewed(context, action.review, answer.gate));
    }
    // External calls are outside the transaction. Each is idempotent for
    // the captured callback and the final transition rechecks that callback.
    if (action.dispatch) {
      await observe('intent.dispatch', async () => {
        const ack = await dispatch(action.dispatch);
        if (ack?.accepted !== true) throw new Error('Intent stage dispatch not acknowledged');
      });
      return current(
        scope,
        async ({ db, run, cursor, row }) => {
          if (cursor.callback !== action.dispatch.ownership.stageCallbackId || row.callbackClosed)
            return running;
          if (!cursor.dispatched) {
            cursor.dispatched = true;
            await put(db, run);
          }
          return cursor.slug ? running : waiting;
        },
        action.dispatch.ownership.stageCallbackId,
      );
    }
    const { gate, question, validation, nextStageId, stageId } = action;
    if (gate) {
      try {
        await activities.openEngineGate({
          ...gate,
          kind: 'validation',
          ...(gate.unitSlug && { laneGate: true }),
          prompt: 'Review ' + stageId,
          validation,
          nextStageId,
        });
      } catch (error) {
        if (error.code !== 'CONDITION_FAILED') throw error;
        // Only fail on reproducibly invalid evidence for this closed leg.
        // A concurrent gate, resume or cancellation takes precedence.
        return current(
          scope,
          async (context) => {
            const { cursor, db, meta, row } = context;
            if (cursor.callback !== validation.stageCallbackId) return running;
            if (
              meta.status !== 'RUNNING' ||
              meta.pendingHumanTaskId ||
              !row.callbackClosed ||
              (await read(scope.intentId, 'HUMAN#' + gate.humanTaskId, db))
            )
              throw error;
            return checkCompletion(context, { ...gate, validation }, error);
          },
          validation.stageCallbackId,
        );
      }
    }
    const task = gate ?? question;
    const answer = await activities.resumeHumanTask(task);
    if (answer.pending) return task.unitSlug ? running : waiting;
    if (answer.staleApproval)
      return current(
        scope,
        (context) =>
          context.cursor.callback === validation.stageCallbackId
            ? sections.failed(
                context,
                'Reviewed evidence changed. Restart the stage for a new review.',
              )
            : running,
        validation.stageCallbackId,
      );
    let revise = false;
    if (gate) {
      const { decision } = answer;
      if (!decision.ok) {
        if (decision.reason !== 'request-changes') throw conditionalFailure();
        revise = true;
      } else if (answer.gate.learningsRitual) await activities.recordGateLearning(gate);
    }
    return current(
      scope,
      async (context) => {
        const { meta, cursor, row, db } = context;
        if (cursor.callback !== (validation ?? question).stageCallbackId) return running;
        if (meta.status !== 'RUNNING' || meta.pendingHumanTaskId || !row.callbackClosed)
          throw conditionalFailure();
        await checkEditWindow(db, meta);
        if (gate && !revise) return advance(context);
        if (revise) {
          cursor.round++;
          cursor.validationGateId = task.humanTaskId;
        }
        return claim(context, row, task.humanTaskId);
      },
      (validation ?? question).stageCallbackId,
    );
  }

  const { seal, workers } = createIntentJobs({
    pool,
    clock,
    ids,
    put,
    read,
    current,
    load,
    abort,
    complete: completeStage,
  });
  return Object.freeze({
    drafts,
    files,
    cleanupGateDrafts: blobs && (() => cleanupGateDrafts(pool, blobs)),
    issues: intentLaunch?.issues,
    start: intentLaunch && start,
    lifecycle:
      intentLaunch &&
      createIntentLifecycle({
        archiveStageOutputs,
        enqueue,
        saveMeta,
        inventory,
        retireGate,
        pool,
        ids,
        clock,
        put,
        roles,
        library,
        intentLaunch,
        lock,
        read,
        abort,
      }),
    workers,
    pendingDelivery: delivery.pending,
    reconcileDelivery: delivery.reconcile,
    schedule,
    cancel,
    completeStage: (input, result) => completeStage(input, result),
    step,
    status: (input) => current(intentScope(input), ({ meta }) => ({ state: meta.status })),
  });
}
