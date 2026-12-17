import {
  GATE_ANSWER_MAX_BYTES,
  gateAnswerBytes,
  LOOP_BACK_OPTION,
  OVERRIDE_REASON_MAX,
  GATE_CHOICES,
  gateLearnings,
  gateOverrideReason,
  parseChoice,
} from './gate-answer.js';
import { AUTONOMOUS_GATE_INPUT } from './construction-autonomy.js';

const MAX_STAGE_APPROVAL_DETAIL_BYTES = 300 * 1024;

// The options are the ones the controller offered for this validation round.
export function validationChoice(gate, gateOptions) {
  const gateAnswer = gate?.answer;
  const invalidOverrideReason =
    gateOptions.includes('override-and-approve') &&
    parseChoice(gateAnswer, ['override-and-approve']) === 'override-and-approve' &&
    !gateOverrideReason(gateAnswer);
  if (invalidOverrideReason) return 'request-changes';
  // Unrecognized answers on legacy clear gates can approve. A blocked
  // gate must always fall back to another revision.
  return (
    parseChoice(gateAnswer, gateOptions) ??
    (gate?.status !== 'rejected' && gateOptions.includes('approve') ? 'approve' : 'request-changes')
  );
}

const validHumanAnswer = (answeredBy, answer) =>
  typeof answeredBy === 'string' &&
  answeredBy.trim().length > 0 &&
  gateAnswerBytes(answer) <= GATE_ANSWER_MAX_BYTES;

// A worker question can resume a conversation. It cannot carry a
// controller override, a loop-back or a grant, even as a nested response.
const controllerChoices = [LOOP_BACK_OPTION, 'override-and-approve', 'grant-autonomy'];
export function validQuestionAnswer({ status, answer, answeredBy }) {
  return (
    status === 'answered' &&
    answer != null &&
    validHumanAnswer(answeredBy, answer) &&
    !parseChoice(answer, controllerChoices) &&
    ![answer?.perQuestion, answer?.answers].some(
      (entries) =>
        Array.isArray(entries) &&
        entries.some((entry) => parseChoice(entry?.answer ?? entry, controllerChoices)),
    )
  );
}

// Changing how many human reviews remain requires an explicit choice.
// A feedback field cannot grant autonomy or contradict that choice.
export function offeredSectionMode(gate, { status, answer, answeredBy } = gate) {
  if (!['approved', 'answered'].includes(status) || !validHumanAnswer(answeredBy, answer))
    return null;
  const fields =
    typeof answer === 'string'
      ? [answer]
      : [answer?.decision, answer?.mode, answer?.choice].filter((value) => value !== undefined);
  const choices = new Set(
    fields.map((value) => (typeof value === 'string' ? parseChoice(value, gate.options) : null)),
  );
  const feedback =
    typeof answer?.freeText === 'string' ? parseChoice(answer.freeText, gate.options) : null;
  if (feedback && !choices.has(feedback)) return null;
  return choices.size === 1 ? [...choices][0] : null;
}

// New policy-evaluated gates require a recognized human decision. Keep the
// legacy unparsed-answer fallback confined to existing workflow histories.
export function offeredValidationChoice(gate, { status, answer, answeredBy } = gate) {
  if (!validHumanAnswer(answeredBy, answer)) return null;
  const choice =
    parseChoice(answer, GATE_CHOICES) ??
    (answer == null && status === 'approved' ? 'approve' : null);
  if (
    !choice ||
    !gate.options.includes(choice) ||
    (choice === 'override-and-approve' &&
      (typeof answer?.reason !== 'string' || answer.reason.trim().length > OVERRIDE_REASON_MAX)) ||
    (choice === LOOP_BACK_OPTION && (!gate.loopBackTarget || status !== 'rejected')) ||
    (status === 'rejected' && choice !== 'request-changes' && choice !== LOOP_BACK_OPTION)
  )
    return null;
  return validationChoice({ status, answer }, gate.options) === choice ? choice : null;
}

export const learningRitualEnabled = (policy) => policy?.learnings === 'on';

// null means the ritual was disabled. An empty string records that the
// reviewer had nothing to add. Only a nonempty lesson triggers a write.
export const approvalLearning = (gate, enabled = gate?.learningsRitual) =>
  enabled ? gateLearnings(gate?.answer) : null;

export function buildOverrideEvidence(gate, stageId, overridable) {
  const codes = overridable.map((item) => item.code);
  const reason = gateOverrideReason(gate?.answer);
  // Keep sensor overrides in their own receipt; stage approval
  // records its override details alongside the approved inputs below.
  const codesByKind = new Map();
  for (const item of overridable) {
    const itemKind = item.receiptKind ?? 'sensor-override';
    codesByKind.set(itemKind, [...(codesByKind.get(itemKind) ?? []), item.code]);
  }
  const kind = [...codesByKind.keys()][0] ?? 'sensor-override';
  // Upstream records a dedicated audit row when a human overrides a
  // BLOCKING sensor verdict, naming the sensors, their results and
  // the reasons (upstream §2.6). Reproduced verbatim as a structured
  // sub-object rather than prose, so an auditor can query it. Absent
  // when the override was of something other than a sensor, which is
  // how "was a sensor overridden here?" stays answerable.
  const overriddenSensors = overridable
    .filter((item) => item.code === 'sensor_gate_blocking')
    .map((item) => ({
      sensorId: item.detail?.sensorId ?? null,
      result: item.detail?.result ?? null,
      reason: item.detail?.reason ?? null,
    }))
    .filter((item) => item.sensorId);
  const blockingSensorOverride = overriddenSensors.length
    ? {
        blockingSensorOverride: true,
        sensorIds: overriddenSensors.map((item) => item.sensorId),
        sensors: overriddenSensors,
      }
    : {};
  const stageApprovalOverride = codesByKind.has('stage-approval')
    ? {
        findingCodes: codesByKind.get('stage-approval'),
        reason,
      }
    : null;

  const receipts = [];
  for (const [receiptKind, kindCodes] of codesByKind) {
    if (receiptKind === 'stage-approval') continue;
    receipts.push({
      kind: receiptKind,
      choice: 'override-and-approve',
      decidedBy: gate?.answeredBy ?? null,
      decidedByName: gate?.answeredByName ?? null,
      humanTaskId: gate?.humanTaskId ?? null,
      detail: {
        findingCodes: kindCodes,
        reason,
        ...(receiptKind === 'sensor-override' ? blockingSensorOverride : {}),
      },
    });
  }
  return {
    stageApprovalOverride,
    receipts,
    event: {
      type: 'v2.gate.override',
      actor: gate?.answeredByName ?? gate?.answeredBy ?? null,
      summary: `${gate?.answeredByName || 'Someone'} overrode ${codes.length} blocking finding(s) and approved ${stageId}: ${codes.join(', ')}`,
      detail: {
        findingCodes: codes,
        reason,
        receiptKind: kind,
        receiptKinds: [...codesByKind.keys()],
        ...blockingSensorOverride,
      },
    },
  };
}

export function stageApprovalDetail({
  stageInstanceId,
  unitSlug,
  sectionIndex,
  producedHeads,
  learning = null,
  autoApprove = false,
  stageApprovalOverride,
}) {
  // `producedHeads` is an INTENT-WIDE observation (the container
  // reads every current artifact head). A human approving THIS
  // stage reviewed only what THIS stage produced, so the approval
  // covers that subset alone — otherwise approving stage B would
  // silently re-approve stage A's edited output and the next
  // consumer's change control would never ask about it. A head with
  // no recorded producer (legacy intents) stays in scope, because an
  // unattributed artifact cannot be proven to belong elsewhere.
  const observedHeads = producedHeads ?? [];
  const stageHeads = observedHeads.filter(
    (head) =>
      head?.stageInstanceId == null ||
      head.stageInstanceId === '' ||
      head.stageInstanceId === stageInstanceId,
  );
  const approvedInputs = stageHeads.map((head) => ({
    logicalKey: head.logicalKey,
    snapshotHash: head.snapshotHash,
  }));
  const detail = {
    ...stageApprovalOverride,
    approvedInputs,
    // Upstream mandates a marker string on an autonomous
    // completion, so the receipt — not just the timeline — says
    // which gates a human actually stood at.
    ...(autoApprove ? { autonomous: true, userInput: AUTONOMOUS_GATE_INPUT } : {}),
    // Producing-stage and lane attribution for everything the
    // decision covers, recorded once rather than per entry.
    approvedInputsScope: {
      stageInstanceId: stageInstanceId ?? null,
      sectionIndex: sectionIndex ?? stageHeads[0]?.sectionIndex ?? null,
      unitSlug: unitSlug ?? stageHeads[0]?.unitSlug ?? null,
    },
    ...(observedHeads.length > stageHeads.length
      ? { observedInputsOutOfScope: observedHeads.length - stageHeads.length }
      : {}),
    ...(learning !== null ? { learnings: learning ? 'offered' : 'none' } : {}),
  };
  let boundedDetail = detail;
  if (Buffer.byteLength(JSON.stringify(detail), 'utf8') > MAX_STAGE_APPROVAL_DETAIL_BYTES) {
    let low = 0;
    let high = approvedInputs.length;
    while (low <= high) {
      const count = Math.floor((low + high) / 2);
      const candidate = {
        ...detail,
        approvedInputs: approvedInputs.slice(0, count),
        approvedInputsTruncated: true,
        approvedInputsOmitted: approvedInputs.length - count,
      };
      if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') <= MAX_STAGE_APPROVAL_DETAIL_BYTES) {
        boundedDetail = candidate;
        low = count + 1;
      } else {
        high = count - 1;
      }
    }
    if (boundedDetail === detail) {
      throw new Error('stage-approval receipt detail exceeds its safe size limit');
    }
  }
  return boundedDetail;
}
