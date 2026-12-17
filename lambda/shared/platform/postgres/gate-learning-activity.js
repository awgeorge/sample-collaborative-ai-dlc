import { createHash, randomUUID } from 'node:crypto';
import { buildGateLearning } from '../../gate-learning.js';
import { gateLearnings, gateOverrideReason, GATE_CHOICES, parseChoice } from '../../gate-answer.js';
import { GRANT_AUTONOMY_OPTION } from '../../construction-autonomy.js';
import { buildEventRow, humanTaskKey, receiptKey } from '../../v2-process-keys.js';
import { conditionalFailure, requireIdentifier } from '../contracts.js';
import { stageOwnerHash } from './stage-lifecycle.js';

function requireApproval(input, gate, receipt, stage) {
  const { executionId, humanTaskId, orchestratorRunId, stageInstanceId, attempt } = input;
  if (
    gate?.kind !== 'validation' ||
    gate.learningsRitual !== true ||
    gate.executionId !== executionId ||
    gate.humanTaskId !== humanTaskId ||
    gate.orchestratorRunId !== orchestratorRunId ||
    gate.stageInstanceId !== stageInstanceId ||
    (gate.stageAttempt != null && gate.stageAttempt !== attempt) ||
    (gate.validationOwnerHash && gate.validationOwnerHash !== stageOwnerHash(stage)) ||
    gate.stageCallbackId != null ||
    gate.unitSlug != null ||
    gate.laneGate ||
    !['approved', 'answered'].includes(gate.status) ||
    !gate.answeredBy
  )
    throw conditionalFailure('Learning requires an answered controller validation gate');
  if (
    receipt?.humanTaskId !== humanTaskId ||
    receipt.decidedBy !== gate.answeredBy ||
    receipt.kind !== 'stage-approval' ||
    receipt.stageInstanceId !== stageInstanceId ||
    receipt.attempt !== attempt ||
    (gate.validationEvidenceHash && receipt.boundDigest !== gate.validationEvidenceHash) ||
    !Array.isArray(gate.options) ||
    !gate.options.includes(receipt.choice) ||
    !['approve', 'override-and-approve', GRANT_AUTONOMY_OPTION].includes(receipt.choice) ||
    receipt.detail?.autonomous
  )
    throw conditionalFailure('Learning requires the matching human stage approval');
  const choice = parseChoice(gate.answer, GATE_CHOICES);
  if (
    (choice && choice !== receipt.choice) ||
    (!choice && receipt.choice !== 'approve') ||
    (receipt.choice === 'override-and-approve' && !gateOverrideReason(gate.answer))
  )
    throw conditionalFailure('Learning answer disagrees with approval');
}

// The controller already holds the execution and project locks. Use the committed
// approval, never worker-supplied prose, identity or the run that happens to be active.
export async function recordGateLearning(db, input, stage, save) {
  const {
    projectId,
    intentId,
    executionId,
    orchestratorRunId,
    stageInstanceId,
    attempt,
    humanTaskId,
  } = input;
  requireIdentifier(humanTaskId, 'humanTaskId');
  if (
    !Number.isSafeInteger(attempt) ||
    attempt < 0 ||
    stage.attempt !== attempt ||
    stage.executionId !== executionId ||
    stage.stageInstanceId !== stageInstanceId ||
    (stage.orchestratorRunId && stage.orchestratorRunId !== orchestratorRunId) ||
    stage.unitSlug != null
  )
    throw conditionalFailure('Learning stage attempt changed');
  requireIdentifier(stage.stageId, 'stageId');
  const read = async (key) =>
    (
      await db.query('SELECT data FROM process_records WHERE execution_id=$1 AND record_key=$2', [
        executionId,
        key.sk,
      ])
    ).rows[0]?.data;
  const gate = await read(humanTaskKey(executionId, humanTaskId));
  const receipt = await read(
    receiptKey(executionId, { kind: 'stage-approval', stageInstanceId, attempt }),
  );
  requireApproval(input, gate, receipt, stage);
  const rule = buildGateLearning({
    stageId: stage.stageId,
    stageInstanceId,
    learnings: gateLearnings(gate.answer),
    recordedBy: gate.answeredBy,
    recordedByName: gate.answeredByName,
  });
  if (!rule) return { ok: false, reason: 'missing_input' };
  if (receipt.detail?.learnings !== 'offered')
    throw conditionalFailure('Approval did not accept a learning');

  // The receipt time and gate id are immutable. The timeline row doubles as a
  // replay marker even if another author has since revised this project rule.
  const { id, layer, title } = rule;
  const event = buildEventRow({
    executionId,
    stageInstanceId,
    type: 'v2.learning.recorded',
    // Engine gate IDs include the run ID. Keep it out of the public event.
    eventId: createHash('sha256')
      .update(JSON.stringify(['gate-learning', executionId, humanTaskId]))
      .digest('hex'),
    now: receipt.decidedAt,
    actor: gate.answeredByName ?? gate.answeredBy,
    summary: `${gate.answeredByName || 'Someone'} recorded a learning at the ${stage.stageId} gate: ${title}`,
    detail: { id, layer },
  });
  const result = { ok: true, id, layer };
  if (await read(event)) return result;
  // Project knowledge merges properties across revisions. An unnamed reviewer
  // must clear the display name left by an earlier approval of the same rule.
  rule.props.recorded_by_name ??= '';
  await save(rule);
  await db.query('INSERT INTO process_records(execution_id,record_key,data) VALUES($1,$2,$3)', [
    executionId,
    event.sk,
    event,
  ]);
  const eventId = randomUUID();
  await db.query(
    'INSERT INTO application_events(id,project_id,intent_id,payload) VALUES($1,$2,$3,$4)',
    [
      eventId,
      projectId,
      intentId,
      { action: 'knowledge.changed', eventId, projectId, intentId, refresh: true },
    ],
  );
  return result;
}
