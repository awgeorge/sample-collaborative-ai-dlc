import { overridableFindings } from '../../gate-preconditions.js';
import { buildEventRow, buildReceiptRow, receiptKey } from '../../v2-process-keys.js';
import {
  approvalLearning,
  buildOverrideEvidence,
  offeredValidationChoice,
  stageApprovalDetail,
} from '../../validation-approval.js';
import { buildGateOptions } from '../../workflow-decisions.js';
import { conditionalFailure } from '../contracts.js';
import { readValidationEvidence } from './validation-evidence.js';

// Called under the execution lock. A stale digest returns null before any write.
// The answered task is the only source of
// reviewer identity, approval choice, override reason and learning disposition.
export async function recordStageApproval(db, input, gate, stage, { read, put, clock, ids }) {
  const { executionId, stageInstanceId, attempt, humanTaskId } = input;
  const choice = offeredValidationChoice(gate);
  if (!choice) throw conditionalFailure('No valid human decision');
  if (!['approve', 'override-and-approve'].includes(choice)) return { ok: false, reason: choice };
  if (!buildGateOptions({ findings: gate.findings }).includes(choice))
    throw conditionalFailure('Findings do not permit this approval');

  const { unitSlug, sectionIndex } = gate;
  const scope = { executionId, stageInstanceId, attempt, unitSlug, sectionIndex };
  const key = receiptKey(executionId, {
    kind: 'stage-approval',
    stageInstanceId,
    attempt,
    unitSlug,
  });
  const before = await read(executionId, key.sk, db);
  const result = { ok: true, choice };
  // All evidence and audit events commit with this receipt. On replay the
  // reviewed artifact heads may have been edited by another stage.
  if (before) {
    if (
      before.humanTaskId !== humanTaskId ||
      before.sectionIndex !== sectionIndex ||
      before.decidedBy !== gate.answeredBy ||
      before.choice !== choice ||
      before.boundDigest !== gate.validationEvidenceHash
    )
      throw conditionalFailure('Another decision already owns this attempt');
    return result;
  }
  const evidence = await readValidationEvidence(db, input, stage);
  if (evidence.hash !== gate.validationEvidenceHash) return null;

  const now = clock();
  const receipt = (fields) =>
    put(
      db,
      buildReceiptRow({
        ...scope,
        ...fields,
        boundDigest: evidence.hash,
        now,
      }),
      true,
    );
  const event = (fields) =>
    put(
      db,
      buildEventRow({
        executionId,
        stageInstanceId,
        unitSlug,
        sectionIndex,
        ...fields,
        eventId: ids(),
        now,
      }),
      true,
    );
  const override =
    choice === 'override-and-approve'
      ? buildOverrideEvidence(gate, stage.stageId, overridableFindings(gate.findings))
      : null;
  if (override) {
    for (const row of override.receipts) {
      if (row.kind !== 'sensor-override' || !row.detail.sensorIds?.length)
        throw conditionalFailure('Invalid sensor override evidence');
      await receipt(row);
    }
    await event(override.event);
  }
  await receipt({
    kind: 'stage-approval',
    humanTaskId,
    choice,
    decidedBy: gate.answeredBy,
    decidedByName: gate.answeredByName,
    detail: stageApprovalDetail({
      stageInstanceId,
      ...(unitSlug ? { unitSlug, sectionIndex } : {}),
      producedHeads: evidence.heads,
      learning: approvalLearning(gate),
      stageApprovalOverride: override?.stageApprovalOverride,
    }),
  });
  await event({
    type: 'v2.stage.validated',
    actor: 'orchestrator',
    summary: `Stage ${stage.stageId} approved by human validation`,
  });
  return result;
}
