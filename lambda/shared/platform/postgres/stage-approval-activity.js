import { overridableFindings } from '../../gate-preconditions.js';
import { buildEventRow, buildReceiptRow, receiptKey } from '../../v2-process-keys.js';
import { buildOverrideEvidence, stageApprovalDetail } from '../../validation-approval.js';
import { buildGateOptions } from '../../workflow-decisions.js';
import { conditionalFailure } from '../contracts.js';
import { offeredValidationChoice, readValidationEvidence } from './validation-evidence.js';

// Called under the execution lock. The consumed task is the only source of
// reviewer identity, approval choice, override reason and learning disposition.
export async function recordStageApproval(db, input, gate, stage, { read, put, clock, ids }) {
  const { executionId, stageInstanceId, attempt, humanTaskId } = input;
  const choice = offeredValidationChoice(gate, gate);
  if (!choice) throw conditionalFailure('No valid human decision');
  if (!['approve', 'override-and-approve'].includes(choice)) return { ok: false, reason: choice };
  if (!buildGateOptions({ findings: gate.findings }).includes(choice))
    throw conditionalFailure('Findings do not permit this approval');

  const scope = { executionId, stageInstanceId, attempt };
  const key = receiptKey(executionId, { kind: 'stage-approval', stageInstanceId, attempt });
  const before = await read(executionId, key.sk, db);
  const result = { ok: true, choice };
  // All evidence and audit events commit with this receipt. On replay the
  // reviewed artifact heads may have been edited by another stage.
  if (before) {
    if (
      before.humanTaskId !== humanTaskId ||
      before.decidedBy !== gate.answeredBy ||
      before.choice !== choice ||
      before.boundDigest !== gate.validationEvidenceHash
    )
      throw conditionalFailure('Another decision already owns this attempt');
    return result;
  }
  const evidence = await readValidationEvidence(db, input, stage);
  if (evidence.hash !== gate.validationEvidenceHash)
    throw conditionalFailure('Reviewed evidence changed');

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
      producedHeads: evidence.heads,
      gate,
      learningsRitual: gate.learningsRitual === true,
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
