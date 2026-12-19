import { resumeTrace, timeOnCommit } from '../telemetry.js';
import { GATE_ANSWER_MAX_BYTES, gateAnswerBytes } from '../../gate-answer.js';
import { gateDocumentKind, validGateDraft } from '../../gate-draft.js';
import { retireGateDraft } from './gate-documents.js';
import { commitGateFiles } from './intent-gate-files.js';
import { stageFor } from './intent-cursor.js';
import {
  buildHumanTaskRow,
  buildSteeringRow,
  executionTypeStateIndex,
  humanTaskMatchesOwner,
  HUMAN_TASK_KINDS,
  isHumanTaskAnswerStatus,
} from '../../v2-process-keys.js';
import {
  offeredSectionMode,
  offeredValidationChoice,
  validQuestionAnswer,
} from '../../validation-approval.js';
import { canonicalJson } from '../../workflow-checkpoint.js';
import { transaction } from './database.js';
import { forbidden, lockReviewer, requireStageAccess } from './stage-decisions.js';
import { checkEditWindow } from './quorum-state.js';
import { stageOwnerHash } from './stage-lifecycle.js';
import { batchDecision, batchEvent, prepareBatch } from './batch-approval.js';
import { prepareLadder, recordSectionMode, reviewedPlan } from './section-mode.js';
import { recordStageApproval } from './stage-approval-activity.js';
import {
  prepareValidation,
  readValidationEvidence,
  validationRequestHash,
} from './validation-evidence.js';
import {
  PlatformError,
  conditionalFailure,
  requireFields,
  requireIdentifier,
} from '../contracts.js';

const required = ['projectId', 'intentId', 'executionId', 'orchestratorRunId', 'humanTaskId'];
const scopeFields = [...required, 'stageInstanceId', 'unitSlug', 'sectionIndex'];

// Rebuild only the original definition. A retry may see a committed answer
// or a consumed callback, neither of which changes what was originally asked.
const definition = (gate) =>
  canonicalJson(buildHumanTaskRow({ ...gate, status: 'pending', now: null }));

const sameLane = (gate, owner) =>
  (owner.unitSlug ?? null) === gate.unitSlug && (owner.sectionIndex ?? null) === gate.sectionIndex;

const matchesAttempt = (stage, gate) =>
  stage != null &&
  (stage.attempt ?? 0) === gate.stageAttempt &&
  (!gate.validationOwnerHash ||
    (stage.state === 'SUCCEEDED' && stageOwnerHash(stage) === gate.validationOwnerHash)) &&
  (!stage.orchestratorRunId || stage.orchestratorRunId === gate.orchestratorRunId) &&
  (stage.unitSlug ?? null) === gate.unitSlug &&
  (!gate.validationOwnerHash || !gate.laneGate || sameLane(gate, stage)) &&
  humanTaskMatchesOwner({
    task: gate,
    stageInstanceId: stage.stageInstanceId,
    unitSlug: stage.unitSlug,
    sectionIndex: stage.sectionIndex,
  });

const ownsQuestion = (stage, gate) =>
  stage?.stageCallbackId === gate.stageCallbackId && stage.pendingHumanTaskId === gate.humanTaskId;

// Uploads, drafts and submitted decisions must address the same live cursor.
async function hostedGateOwner(db, read, meta, gate, intentRoute) {
  const sectionReview = gate.batchEvidenceHash || gate.ladderPlanHash;
  const run = await read(meta.executionId, 'INTENT#' + gate.orchestratorRunId, db);
  const cursor = run?.section
    ? run.section.lanes.find((l) => l.state === 'RUNNING' && l.slug === gate.unitSlug)
    : run;
  const lane = Boolean(gate.laneGate || (gate.stageCallbackId && gate.unitSlug));
  if (
    run?.scope?.route !== intentRoute ||
    run.scope.projectId !== meta.projectId ||
    (meta.intentOAuthClientId &&
      run.copilot?.binding?.oauthClientId !== meta.intentOAuthClientId) ||
    run.scope.intentId !== meta.intentId ||
    run.scope.orchestratorRunId !== meta.orchestratorRunId ||
    (sectionReview
      ? run.section?.index !== gate.sectionIndex
      : !cursor ||
        stageFor(run, cursor).stageInstanceId !== gate.stageInstanceId ||
        (lane && run.section?.index !== gate.sectionIndex)) ||
    (lane
      ? meta.status !== 'RUNNING' || meta.pendingHumanTaskId
      : meta.status !== 'WAITING' || meta.pendingHumanTaskId !== gate.humanTaskId)
  )
    throw forbidden();
  resumeTrace(run);
  return (
    gate.kind === 'question' && !!gate.stageCallbackId && gate.stageCallbackId === cursor?.callback
  );
}

async function pendingHostedGate(db, read, meta, humanTaskId, route) {
  const gate = await read(meta.intentId, 'HUMAN#' + humanTaskId, db);
  if (
    !gate ||
    gate.status !== 'pending' ||
    gate.humanTaskId !== humanTaskId ||
    gate.orchestratorRunId !== meta.orchestratorRunId
  )
    throw conditionalFailure('Gate is no longer pending');
  await checkEditWindow(db, meta);
  const question = await hostedGateOwner(db, read, meta, gate, route);
  const section = gate.batchEvidenceHash || gate.ladderPlanHash;
  if (!question && !section && !gate.validationEvidenceHash) throw forbidden();
  let stage;
  if (gate.stageInstanceId) {
    stage = await read(meta.intentId, 'STAGE#' + gate.stageInstanceId, db);
    if (
      !stage ||
      (question && !ownsQuestion(stage, gate)) ||
      (gate.stageAttempt != null && !matchesAttempt(stage, gate))
    )
      throw conditionalFailure();
  }
  return { gate, stage, question, section };
}

export async function requireFileGate(
  db,
  { read, library, roles },
  meta,
  reviewer,
  humanTaskId,
  route,
) {
  const { gate, stage, section } = await pendingHostedGate(db, read, meta, humanTaskId, route);
  await requireStageAccess(
    db,
    { library, roles },
    { ...reviewer, meta },
    [gate.stageInstanceId],
    section ? gate : null,
  );
  return { gate, stage };
}

// Reuse the upload and decision ownership checks. A review references
// evaluated stage or batch evidence, never a live worker question.
async function draftTarget(db, read, meta, humanTaskId, kind) {
  requireIdentifier(humanTaskId, 'humanTaskId');
  if (
    !meta.intentRoute ||
    !meta.intentOAuthClientId ||
    meta.agentCli !== 'copilot' ||
    !meta.methodologyRelease ||
    meta.methodologyReleaseTest ||
    meta.configurationPending
  )
    throw conditionalFailure('This execution does not support shared answers');
  const { gate, stage, question } = await pendingHostedGate(
    db,
    read,
    meta,
    humanTaskId,
    meta.intentRoute,
  );
  if (!kind || gateDocumentKind(gate) !== kind)
    throw conditionalFailure('This gate does not offer that editor');
  if (kind === 'review') return { gate };
  if (
    !question ||
    stage?.state !== 'WAITING_FOR_HUMAN' ||
    stage.orchestratorRunId !== meta.orchestratorRunId ||
    !sameLane(gate, stage)
  )
    throw conditionalFailure('Question is no longer active');
  let questions = gate.questions;
  if (typeof questions === 'string') {
    try {
      questions = JSON.parse(questions);
    } catch {
      questions = null;
    }
  }
  if (!Array.isArray(questions) || !questions.length)
    throw new PlatformError('gate_not_question', 'Only structured questions have draft answers');
  return { gate, questions };
}

function checkedFeedback(input) {
  requireFields(input, ['feedback']);
  const { feedback } = input;
  if (
    typeof feedback !== 'string' ||
    !feedback.isWellFormed() ||
    feedback.includes('\0') ||
    gateAnswerBytes({ decision: 'request-changes', feedback }) > GATE_ANSWER_MAX_BYTES
  )
    throw new PlatformError('invalid_gate_draft', 'Expected feedback within the gate answer limit');
  return feedback;
}

function checkedDraft(input, questions) {
  requireFields(input, ['answers', 'agentNote']);
  const { draft, error } = validGateDraft(input, questions.length);
  if (error) throw new PlatformError('invalid_gate_draft', error);
  for (const [index, entry] of input.answers.entries()) {
    requireFields(entry, ['selectedOptions', 'freeText']);
    const selected = entry.selectedOptions;
    const question = questions[index];
    if (
      new Set(selected).size !== selected.length ||
      (question?.type === 'single' && selected.length > 1) ||
      selected.some((i) => i >= (question?.options?.length ?? 0))
    )
      throw new PlatformError('invalid_gate_draft', 'Choose options offered by this question');
  }
  for (const text of [draft.agentNote, ...draft.answers.map((a) => a.freeText)])
    if (text && (!text.isWellFormed() || text.includes('\0')))
      throw new PlatformError('invalid_gate_draft', 'Expected valid question text');
  return draft;
}

export function createHumanTaskRepository({
  getExecution,
  intentLaunch,
  library,
  roles,
  pool,
  clock,
  ids,
  read,
  put,
  lock,
  active,
  saveMeta,
}) {
  const lockController = async (db, input) => {
    for (const name of required) requireIdentifier(input[name], name);
    const meta = await lock(db, input.executionId);
    if (
      !active(meta) ||
      meta.projectId !== input.projectId ||
      meta.intentId !== input.intentId ||
      meta.orchestratorRunId !== input.orchestratorRunId
    )
      throw conditionalFailure();
    await checkEditWindow(db, meta);
    return meta;
  };
  const approve = async (db, input, gate, stage) => {
    const { executionId, humanTaskId, orchestratorRunId, stageInstanceId, attempt } = input;
    if (
      gate?.kind !== 'validation' ||
      !gate.validationEvidenceHash ||
      !gate.validationOwnerHash ||
      !isHumanTaskAnswerStatus(gate.status) ||
      gate.humanTaskId !== humanTaskId ||
      gate.executionId !== executionId ||
      gate.orchestratorRunId !== orchestratorRunId ||
      gate.stageInstanceId !== stageInstanceId ||
      gate.stageCallbackId != null ||
      (gate.laneGate
        ? !sameLane(gate, input)
        : input.unitSlug != null ||
          (input.sectionIndex != null && input.sectionIndex !== gate.sectionIndex)) ||
      !Number.isSafeInteger(attempt) ||
      attempt < 0 ||
      gate.stageAttempt !== attempt
    )
      throw conditionalFailure('Expected a validation gate for this stage');
    stage ??= await read(executionId, `STAGE#${stageInstanceId}`, db);
    if (!matchesAttempt(stage, gate)) throw conditionalFailure('Gate stage attempt changed');
    return recordStageApproval(db, input, gate, stage, { read, put, clock, ids });
  };
  const insertGate = async (db, meta, item, park) => {
    if (park && meta.pendingHumanTaskId)
      throw conditionalFailure('Execution is already waiting on another gate');
    const saved = await put(db, item, true);
    if (park)
      await saveMeta(db, { ...meta, status: 'WAITING', pendingHumanTaskId: item.humanTaskId });
    return saved;
  };
  return {
    async openEngineGate(input) {
      requireFields(input, [
        ...scopeFields,
        'attempt',
        'kind',
        'validation',
        'batch',
        'skeleton',
        'ladder',
        'prompt',
        'options',
        'questions',
        'skipTargets',
        'recomposeTargets',
        'nextStageId',
        'findings',
        'detail',
        'learningsRitual',
        'loopBackTarget',
        'loopBackReason',
        'loopBackStatus',
        'loopBackNote',
        'laneGate',
      ]);
      const { executionId, humanTaskId, orchestratorRunId, stageInstanceId, attempt } = input;
      if (
        !HUMAN_TASK_KINDS.includes(input.kind) ||
        [input.batch, input.skeleton, input.ladder, input.validation].filter(
          (value) => value !== undefined,
        ).length > 1 ||
        (input.validation !== undefined &&
          (input.kind !== 'validation' ||
            Boolean(input.laneGate) !== (input.unitSlug != null) ||
            (input.laneGate &&
              (!Number.isSafeInteger(input.sectionIndex) ||
                input.sectionIndex < 0 ||
                input.loopBackTarget != null)) ||
            input.options != null)) ||
        (input.laneGate != null && typeof input.laneGate !== 'boolean') ||
        (input.kind === 'validation' && !stageInstanceId) ||
        (stageInstanceId == null ? attempt != null : !Number.isSafeInteger(attempt) || attempt < 0)
      )
        throw new PlatformError('INVALID_GATE', 'Invalid engine gate kind, lane or stage attempt');
      if (stageInstanceId != null) requireIdentifier(stageInstanceId, 'stageInstanceId');
      if (input.laneGate || input.unitSlug != null) requireIdentifier(input.unitSlug, 'unitSlug');
      return transaction(pool, async (db) => {
        const meta = await lockController(db, input);
        const item = { ...buildHumanTaskRow({ ...input, now: clock() }), orchestratorRunId };
        let stage;
        if (stageInstanceId) {
          item.stageAttempt = attempt;
          stage = await read(executionId, `STAGE#${stageInstanceId}`, db);
          if (
            !matchesAttempt(stage, item) ||
            (input.validation && item.laneGate && !sameLane(item, stage))
          )
            throw conditionalFailure('Gate stage attempt changed');
        }
        const saved = await read(executionId, item.sk, db);
        if (input.validation !== undefined) {
          item.validationRequestHash = validationRequestHash(definition(item), input.validation);
          if (!saved) Object.assign(item, await prepareValidation(db, input, stage));
        }
        if (input.batch !== undefined || input.skeleton !== undefined) {
          item.batchRequestHash = validationRequestHash(
            definition(item),
            input.skeleton === undefined ? input.batch : { skeleton: input.skeleton },
          );
          if (!saved) Object.assign(item, await prepareBatch(db, meta, input));
        }
        if (input.ladder !== undefined) {
          item.batchRequestHash = validationRequestHash(definition(item), { ladder: input.ladder });
          if (!saved) Object.assign(item, await prepareLadder(db, meta, input, read));
        }
        if (!saved) await insertGate(db, meta, item, !item.laneGate);
        else if (
          saved.orchestratorRunId !== orchestratorRunId ||
          saved.stageCallbackId != null ||
          saved.stageAttempt !== item.stageAttempt ||
          saved.status === 'superseded' ||
          (!saved.laneGate &&
            !saved.callbackConsumedAt &&
            meta.pendingHumanTaskId !== humanTaskId) ||
          saved.validationRequestHash !== item.validationRequestHash ||
          (saved.validationOwnerHash && !matchesAttempt(stage, saved)) ||
          saved.batchRequestHash !== item.batchRequestHash ||
          (!saved.batchRequestHash &&
            !saved.validationRequestHash &&
            definition(saved) !== definition(item))
        )
          throw conditionalFailure('Gate identity already belongs to a different request');
        return { humanTaskId };
      });
    },
    async createHumanTask({ ownership, orchestratorRunId, ifOrchestratorRunId, ...input }) {
      if (ownership && input.stageInstanceId !== ownership.stageInstanceId)
        throw conditionalFailure('Gate stage scope mismatch');
      const item = buildHumanTaskRow({
        ...input,
        humanTaskId: input.humanTaskId ?? ids(),
        now: clock(),
      });
      const runId = ownership?.orchestratorRunId ?? ifOrchestratorRunId ?? orchestratorRunId;
      return transaction(pool, async (db) => {
        const meta = await lock(db, input.executionId, ownership);
        if (runId && (meta.orchestratorRunId !== runId || !active(meta)))
          throw conditionalFailure();
        const park = ownership ? !input.unitSlug : orchestratorRunId && !input.laneGate;
        if (runId) item.orchestratorRunId = runId;
        if (ownership) {
          item.stageCallbackId = ownership.stageCallbackId;
          const stage = await read(input.executionId, `STAGE#${input.stageInstanceId}`, db);
          if (meta.intentRoute && item.kind === 'question') item.stageAttempt = stage.attempt ?? 0;
          await put(db, {
            ...stage,
            state: 'WAITING_FOR_HUMAN',
            ...executionTypeStateIndex({
              executionId: input.executionId,
              type: 'STAGE',
              state: 'WAITING_FOR_HUMAN',
              id: input.stageInstanceId,
            }),
            pendingHumanTaskId: item.humanTaskId,
            parkedAt: clock(),
            updatedAt: clock(),
          });
        }
        return insertGate(db, meta, item, park);
      });
    },
    // The independent Yjs host has no launch credentials. Validate the
    // captured route and client against the live run in one read snapshot.
    async activeGateDraft(meta, humanTaskId, kind) {
      return transaction(pool, async (db) => {
        await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
        const current = await getExecution(meta.intentId, undefined, db);
        if (
          !current ||
          current.projectId !== meta.projectId ||
          current.orchestratorRunId !== meta.orchestratorRunId ||
          current.intentRoute !== meta.intentRoute ||
          current.intentOAuthClientId !== meta.intentOAuthClientId
        )
          throw conditionalFailure();
        const { gate } = await draftTarget(db, read, current, humanTaskId, kind);
        return gate;
      });
    },
    async saveHumanTaskDraft({ projectId, intentId, humanTaskId, userId, input }) {
      return transaction(pool, async (db) => {
        const reviewer = await lockReviewer(db, projectId, userId);
        const meta = await lock(db, intentId);
        if (
          !intentLaunch ||
          meta.projectId !== projectId ||
          meta.intentId !== intentId ||
          meta.intentRoute !== intentLaunch.route ||
          meta.intentOAuthClientId !== intentLaunch.oauthClientId
        )
          throw conditionalFailure('The gate belongs to another host');
        const kind = input?.feedback !== undefined ? 'review' : 'sq';
        const { gate, questions } = await draftTarget(db, read, meta, humanTaskId, kind);
        await requireStageAccess(
          db,
          { library, roles },
          { ...reviewer, meta },
          [gate.stageInstanceId],
          gate.batchEvidenceHash ? gate : null,
          'edit',
        );
        const draft =
          kind === 'review'
            ? { draftFeedback: checkedFeedback(input) }
            : { draftAnswer: checkedDraft(input, questions) };
        return put(db, { ...gate, ...draft, draftSavedBy: userId, draftSavedAt: clock() });
      });
    },
    async answerHumanTask(input, review) {
      requireFields(input, [
        'executionId',
        'humanTaskId',
        'status',
        'answer',
        'answeredBy',
        'answeredByName',
        'ifOrchestratorRunId',
        'ifStageCallbackId',
        'ifStageAttempt',
        'stageInstanceId',
      ]);
      if (!isHumanTaskAnswerStatus(input.status))
        throw new PlatformError('INVALID_ANSWER_STATUS', 'Unsupported human-task answer status');
      return transaction(pool, async (db) => {
        const reviewer = review ? await lockReviewer(db, review.projectId, input.answeredBy) : null;
        const meta = await lock(db, input.executionId);
        const gate = await read(input.executionId, `HUMAN#${input.humanTaskId}`, db);
        if (!gate || gate.status !== 'pending') return null;
        await checkEditWindow(db, meta);
        const sectionReview = gate.batchEvidenceHash || gate.ladderPlanHash;
        if (reviewer) {
          if (meta.projectId !== review.projectId || meta.intentId !== input.executionId)
            throw forbidden();
          let question = false;
          if (review.intentRoute) {
            question = await hostedGateOwner(db, read, meta, gate, review.intentRoute);
            if (question && !validQuestionAnswer(input))
              throw new PlatformError(
                'INVALID_GATE_ANSWER',
                'Expected a bounded answer for this task',
              );
          }
          if (!question && !gate.validationEvidenceHash && !sectionReview)
            throw new PlatformError(
              'UNSUPPORTED_GATE',
              'This gate requires another answer handler',
              501,
            );
          const choice = question
            ? 'answered'
            : gate.ladderPlanHash
              ? offeredSectionMode(gate, input)
              : offeredValidationChoice(gate, input);
          if (!choice)
            throw new PlatformError(
              'INVALID_GATE_ANSWER',
              'Expected a decision offered by this gate and a reason for any override',
            );
          const override = choice === 'override-and-approve';
          if (override && reviewer.member.membershipRole !== 'owner') throw forbidden();
          if (!override || review.steering)
            await requireStageAccess(
              db,
              { library, roles },
              { ...reviewer, meta },
              [gate.stageInstanceId],
              sectionReview ? gate : null,
            );
        }
        // Preconditions can narrow the saved owner, never redirect its signal.
        const { orchestratorRunId: runId, stageCallbackId: callback } = gate;
        if (
          (input.ifOrchestratorRunId != null && input.ifOrchestratorRunId !== runId) ||
          (input.ifStageCallbackId != null && input.ifStageCallbackId !== callback) ||
          (input.stageInstanceId != null && input.stageInstanceId !== gate.stageInstanceId) ||
          ((sectionReview || gate.stageAttempt != null) &&
            !(callback ? gate.unitSlug : gate.laneGate) &&
            meta.pendingHumanTaskId !== gate.humanTaskId) ||
          (runId && (meta.orchestratorRunId !== runId || !active(meta)))
        )
          return null;
        let stage;
        if (callback || gate.stageAttempt != null || input.ifStageAttempt !== undefined) {
          stage = await read(input.executionId, 'STAGE#' + gate.stageInstanceId, db);
          if (
            !stage ||
            (callback && !ownsQuestion(stage, gate)) ||
            (gate.stageAttempt != null && !matchesAttempt(stage, gate)) ||
            (input.ifStageAttempt !== undefined && (stage.attempt ?? 0) !== input.ifStageAttempt)
          )
            return null;
          if (gate.validationEvidenceHash) {
            const choice = offeredValidationChoice(gate, input);
            if (!choice) return null;
            if (choice === 'approve' || choice === 'override-and-approve') {
              const evidence = await readValidationEvidence(
                db,
                {
                  projectId: meta.projectId,
                  intentId: meta.intentId,
                  executionId: input.executionId,
                  stageInstanceId: gate.stageInstanceId,
                  attempt: gate.stageAttempt,
                },
                stage,
              );
              if (gate.validationEvidenceHash !== evidence.hash) return null;
            }
          }
        }
        if (gate.batchEvidenceHash && !(await batchDecision(db, meta, gate, input))) return null;
        if (
          gate.ladderPlanHash &&
          (!offeredSectionMode(gate, input) || !(await reviewedPlan(db, meta, gate, read)))
        )
          return null;
        const files = review?.intentRoute
          ? await commitGateFiles(db, put, meta, gate, stage, review.attachmentIds, clock())
          : null;
        const answeredAt = clock();
        timeOnCommit(db, 'gate', gate.kind, gate.createdAt, answeredAt);
        const updated = {
          ...(await retireGateDraft(db, meta, gate, answeredAt)),
          ...(files?.length && { attachments: files }),
          status: input.status,
          answer: input.answer ?? null,
          answeredBy: input.answeredBy ?? null,
          answeredByName: input.answeredByName ?? null,
          answeredAt,
          ...executionTypeStateIndex({
            executionId: input.executionId,
            type: 'HUMAN',
            state: input.status,
            id: input.humanTaskId,
          }),
        };
        const saved = await put(db, updated);
        if (files || meta.hostedLanesParked)
          await saveMeta(db, {
            ...meta,
            ...(meta.hostedLanesParked && { hostedLanesParked: false }),
            ...(files && {
              attachmentRevision: (meta.attachmentRevision ?? 0) + 1,
              answerAttachments: [...(meta.answerAttachments ?? []), ...files],
            }),
          });
        if (runId)
          await db.query(
            'INSERT INTO workflow_outbox(id,execution_id,run_id,signal_name,payload) VALUES($1,$2,$3,$4,$5)',
            [
              `answer:${input.executionId}:${input.humanTaskId}`,
              input.executionId,
              runId,
              'human-task-answered',
              {
                humanTaskId: input.humanTaskId,
                runId,
                stageInstanceId: gate.stageInstanceId,
                stageCallbackId: gate.stageCallbackId ?? null,
              },
            ],
          );
        if (review) {
          const steering = review.steering
            ? await put(
                db,
                buildSteeringRow({
                  executionId: input.executionId,
                  steerId: ids(),
                  kind: 'gate-steer',
                  message: review.steering,
                  targetGateId: gate.humanTaskId,
                  createdBy: input.answeredBy,
                  createdByName: input.answeredByName,
                  now: updated.answeredAt,
                }),
                true,
              )
            : null;
          return { gate: saved, steering };
        }
        return saved;
      });
    },
    async recordStageApproval(input) {
      requireFields(input, [...scopeFields, 'attempt']);
      requireIdentifier(input.stageInstanceId, 'stageInstanceId');
      return transaction(pool, async (db) => {
        const meta = await lockController(db, input);
        const gate = await read(input.executionId, 'HUMAN#' + input.humanTaskId, db);
        if (
          !gate?.callbackConsumedAt ||
          (!gate.laneGate && (meta.status !== 'RUNNING' || meta.pendingHumanTaskId))
        )
          throw conditionalFailure('Expected a consumed validation gate for this stage');
        const decision = await approve(db, input, gate);
        if (!decision) throw conditionalFailure('Reviewed evidence changed');
        return decision;
      });
    },
    async resumeHumanTask(input) {
      requireFields(input, [...scopeFields, 'stageCallbackId', 'attempt']);
      const { executionId, humanTaskId, orchestratorRunId } = input;
      return transaction(pool, async (db) => {
        const meta = await lockController(db, input);
        // A signal only wakes the host. Resolve the decision and its owner
        // from the committed row, even if the answer arrived before the wait.
        const gate = await read(executionId, `HUMAN#${humanTaskId}`, db);
        if (
          gate?.orchestratorRunId !== orchestratorRunId ||
          gate.humanTaskId !== humanTaskId ||
          (gate.laneGate && !gate.unitSlug) ||
          ((gate.batchEvidenceHash || gate.ladderPlanHash) && !sameLane(gate, input)) ||
          (gate.validationOwnerHash && gate.laneGate && !sameLane(gate, input)) ||
          (gate.stageCallbackId ?? null) !== (input.stageCallbackId ?? null) ||
          !humanTaskMatchesOwner({ ...input, task: gate })
        )
          throw conditionalFailure();
        let stage;
        if (gate.stageCallbackId || gate.stageAttempt != null) {
          stage = await read(executionId, `STAGE#${gate.stageInstanceId}`, db);
          if (
            gate.stageCallbackId &&
            (!ownsQuestion(stage, gate) || stage.state !== 'WAITING_FOR_HUMAN')
          )
            throw conditionalFailure();
          if (gate.stageAttempt != null && !matchesAttempt(stage, gate)) throw conditionalFailure();
        }
        // Stage questions park their own lane. Engine gates park META
        // unless the controller explicitly opened a lane gate.
        const lane = gate.stageCallbackId ? gate.unitSlug : gate.laneGate;
        if (!lane) {
          const parked = meta.status === 'WAITING' && meta.pendingHumanTaskId === humanTaskId;
          const resumed = meta.status === 'RUNNING' && !meta.pendingHumanTaskId;
          if (gate.callbackConsumedAt ? !resumed : !parked) throw conditionalFailure();
        }
        if (gate.status === 'pending') return { pending: true };
        if (!isHumanTaskAnswerStatus(gate.status) || !gate.answeredAt) throw conditionalFailure();
        // The intent controller supplies the pinned attempt. Commit its receipt and
        // consumption together, including on replay of an older consumed answer.
        const result = { gate };
        if (input.attempt !== undefined) {
          result.decision = await approve(db, input, gate, stage);
          if (!result.decision) return { staleApproval: true };
        }
        if (gate.callbackConsumedAt) return result;
        if (gate.batchEvidenceHash) {
          const decision = await batchDecision(db, meta, gate);
          if (!decision) throw conditionalFailure('Reviewed batch evidence changed');
          await put(db, batchEvent(gate, decision, ids(), clock()), true);
        }
        if (gate.ladderPlanHash)
          meta.constructionAutonomyMode = await recordSectionMode(db, meta, gate, {
            read,
            put,
            clock,
            ids,
          });
        if (!lane)
          await saveMeta(db, {
            ...meta,
            status: 'RUNNING',
            pendingHumanTaskId: null,
            resumeRequired: null,
          });
        return { ...result, gate: await put(db, { ...gate, callbackConsumedAt: clock() }) };
      });
    },
  };
}
