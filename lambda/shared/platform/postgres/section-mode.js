import { GATE_ANSWER_MAX_BYTES, gateAnswerBytes, parseChoice } from '../../gate-answer.js';
import { buildEventRow, CONSTRUCTION_AUTONOMY_MODES } from '../../v2-process-keys.js';
import { conditionalFailure, requireFields } from '../contracts.js';
import { batchDecision, sectionSkeletonEnabled } from './batch-approval.js';
import { validationRequestHash } from './validation-evidence.js';

export function offeredMode(gate, { answer, status, answeredBy }) {
  if (
    !['answered', 'approved'].includes(status) ||
    typeof answeredBy !== 'string' ||
    !answeredBy.trim() ||
    gateAnswerBytes(answer) > GATE_ANSWER_MAX_BYTES
  )
    return null;
  const choice = parseChoice(answer, CONSTRUCTION_AUTONOMY_MODES);
  return gate.options.includes(choice) ? choice : null;
}

// A decision is for one promotion. Recheck the original solo review before
// allowing a mode change, including after the answer signal was delayed.
export async function reviewedPlan(db, meta, gate, read) {
  const plan = await read(meta.executionId, 'UNITPLAN', db);
  if (
    !plan?.units?.length ||
    plan.autonomyMode != null ||
    validationRequestHash(gate.sectionIndex, plan) !== gate.ladderPlanHash
  )
    return null;
  const { skeletonTaskId } = gate.detail;
  if (skeletonTaskId !== null) {
    const solo = await read(meta.executionId, 'HUMAN#' + skeletonTaskId, db);
    if (
      !solo?.detail?.walkingSkeleton ||
      !solo.batchEvidenceHash ||
      !solo.callbackConsumedAt ||
      solo.orchestratorRunId !== meta.orchestratorRunId ||
      solo.sectionIndex !== gate.sectionIndex ||
      !['approve', 'accept-as-is'].includes(await batchDecision(db, meta, solo))
    )
      return null;
  }
  return plan;
}

export async function prepareLadder(db, meta, input, read) {
  requireFields(input.ladder, ['unitPlan', 'sectionStages', 'skeletonTaskId']);
  const { unitPlan, sectionStages, skeletonTaskId = null } = input.ladder;
  const enabled = sectionSkeletonEnabled(input.sectionIndex, sectionStages);
  if (
    input.kind !== 'approval' ||
    input.unitSlug != null ||
    input.laneGate ||
    input.stageInstanceId != null ||
    input.options != null ||
    input.detail != null ||
    input.findings != null ||
    input.loopBackTarget != null ||
    (enabled ? typeof skeletonTaskId !== 'string' || !skeletonTaskId : skeletonTaskId !== null) ||
    !unitPlan?.units?.length ||
    (enabled && unitPlan.units.length === 1)
  )
    throw conditionalFailure('Expected the captured section and its walking skeleton decision');
  const fields = {
    ladderPlanHash: validationRequestHash(input.sectionIndex, unitPlan),
    options: [...CONSTRUCTION_AUTONOMY_MODES],
    detail: { skeletonTaskId },
  };
  if (!(await reviewedPlan(db, meta, { ...fields, sectionIndex: input.sectionIndex }, read)))
    throw conditionalFailure('The plan changed or the walking skeleton lacks approval');
  return fields;
}

export async function recordSectionMode(db, meta, gate, { read, put, clock, ids }) {
  const choice = offeredMode(gate, gate);
  const plan = await reviewedPlan(db, meta, gate, read);
  if (!choice || !plan) throw conditionalFailure('Section decision changed');
  const now = clock();
  await put(db, {
    ...plan,
    autonomyMode: choice,
    updatedAt: now,
    autonomyDecision: {
      sectionIndex: gate.sectionIndex,
      humanTaskId: gate.humanTaskId,
      skeletonTaskId: gate.detail.skeletonTaskId,
    },
  });
  await put(
    db,
    buildEventRow({
      executionId: meta.executionId,
      eventId: ids(),
      now,
      sectionIndex: gate.sectionIndex,
      type: 'v2.units.autonomy_set',
      actor: gate.answeredByName ?? gate.answeredBy,
      summary: 'Construction autonomy for section ' + gate.sectionIndex + ': ' + choice,
      detail: {
        ...gate.detail,
        humanTaskId: gate.humanTaskId,
        choice,
        decidedBy: gate.answeredBy,
        boundDigest: gate.ladderPlanHash,
      },
    }),
    true,
  );
  return choice;
}
