import { createHash } from 'node:crypto';
import { artifactHeadHashes } from '../../artifact-identity.js';
import {
  evaluateGatePreconditions,
  mergeFindings,
  GATE_EVIDENCE_EVENTS,
} from '../../gate-preconditions.js';
import { SENSOR_APPLICABILITY, SENSOR_RESULTS, severityGate } from '../../v2-sensor-contract.js';
import { learningRitualEnabled } from '../../validation-approval.js';
import { canonicalJson } from '../../workflow-checkpoint.js';
import { buildGateOptions } from '../../workflow-decisions.js';
import { conditionalFailure, requireFields, requireIdentifier } from '../contracts.js';
import { readArtifactEntries } from './artifact-rows.js';
import { stageOwnerHash } from './stage-lifecycle.js';

const digest = (value) => createHash('sha256').update(canonicalJson(value)).digest('hex');

// These rows are immutable. Their keys plus the current artifact fingerprints
// bind the offer to exactly the evidence that was available at review time.
export async function readValidationEvidence(db, scope, stage) {
  // Artifact writers lock the execution keyed by intentId. The controller
  // must hold that same lock throughout the evidence check and receipt write.
  if (scope.executionId !== scope.intentId)
    throw conditionalFailure('Artifact scope differs from the locked execution');
  const ownerHash = stageOwnerHash(stage);
  const { rows } = await db.query(
    `SELECT data FROM process_records
     WHERE execution_id=$1 AND data->>'stageInstanceId'=$2 AND (
       (record_key LIKE 'SENSOR#%' AND data->>'attempt'=$3 AND data->>'ownerHash'=$4)
       OR (record_key LIKE 'RECEIPT#%' AND data->>'attempt'=$3)
       OR (record_key LIKE 'EVENT#%' AND data->>'eventType'=ANY($5::text[]))
     ) ORDER BY record_key`,
    [
      scope.executionId,
      scope.stageInstanceId,
      String(scope.attempt),
      ownerHash,
      GATE_EVIDENCE_EVENTS,
    ],
  );
  const records = rows.map((row) => row.data);
  if (
    stage.unitSlug &&
    records.some(
      (row) =>
        (row.unitSlug != null && row.unitSlug !== stage.unitSlug) ||
        (row.sectionIndex != null && row.sectionIndex !== stage.sectionIndex),
    )
  )
    throw conditionalFailure('Stage evidence belongs to another lane');
  const heads = artifactHeadHashes(
    (await readArtifactEntries(db, scope, true)).map((row) => row.view),
    scope.intentId,
  ).filter(
    (head) =>
      !stage.unitSlug ||
      (head.unitSlug === stage.unitSlug && head.sectionIndex === stage.sectionIndex),
  );
  return {
    receipts: records.filter((row) => row.type === 'Receipt'),
    events: records.filter((row) => row.type === 'Event'),
    sensors: records.filter((row) => row.type === 'SensorRun'),
    heads,
    hash: digest({ stageId: stage.stageId, ownerHash, keys: records.map((row) => row.sk), heads }),
  };
}

function gateVerdicts(declarations, rows) {
  const expected = new Map();
  for (const check of declarations) {
    const id = requireIdentifier(check?.sensorId, 'sensorId');
    if (
      expected.has(id) ||
      !['gate', 'write'].includes(check.fireOn ?? 'write') ||
      !['blocking', 'advisory'].includes(check.severity ?? 'advisory')
    )
      throw conditionalFailure('Invalid pinned sensor definition');
    expected.set(id, check);
  }
  const observed = new Set();
  const verdicts = [];
  for (const row of rows) {
    const check = expected.get(row.sensorId);
    const integrityFailure = row.detail?.releaseIntegrityFailure === true;
    if (!check) {
      // The runtime also records reviewers and platform advisory checks.
      if (row.held || row.severity === 'blocking' || integrityFailure)
        throw conditionalFailure('Unexpected blocking sensor');
      continue;
    }
    if (row.plane !== (check.fireOn ?? 'write') || !SENSOR_RESULTS.includes(row.result))
      throw conditionalFailure('Sensor result does not match the pinned check');
    observed.add(row.sensorId);
    const severity =
      row.held || check.severity === 'blocking' || row.severity === 'blocking'
        ? 'blocking'
        : 'advisory';
    if (row.plane === 'write') {
      if (
        row.held ||
        integrityFailure ||
        severityGate(
          row.result,
          severity,
          row.result === 'INCONCLUSIVE' ? row.applicability : undefined,
        ).held
      )
        throw conditionalFailure('A write sensor held the stage');
      continue;
    }
    if ((integrityFailure || row.held) && row.result === 'PASS')
      throw conditionalFailure('Inconsistent passing sensor result');
    // A skipped check needs positive applicability evidence. Unknown scope
    // and a stale detail flag cannot waive a blocking result.
    const detail = { ...row.detail };
    // Even a false top-level flag masks per-file script explanations.
    if (
      row.held ||
      row.applicability !== SENSOR_APPLICABILITY.NOT_APPLICABLE ||
      row.result !== 'INCONCLUSIVE' ||
      detail.notApplicable !== true
    )
      delete detail.notApplicable;
    verdicts.push({ ...row, severity, detail });
  }
  if (observed.size !== expected.size)
    throw conditionalFailure('Missing sensor evidence for this dispatch');
  return verdicts;
}

export const validationRequestHash = (definition, validation) => digest({ definition, validation });

export async function prepareValidation(db, input, stage) {
  const { validation, attempt } = input;
  requireFields(validation, [
    'stageCallbackId',
    'policy',
    'outputArtifacts',
    'sensors',
    'validationRound',
    'reviewVerdict',
    'ensembleEvidence',
    'changedInputs',
  ]);
  requireIdentifier(validation.stageCallbackId, 'stageCallbackId');
  requireIdentifier(stage.stageId, 'stageId');
  if (
    stage.state !== 'SUCCEEDED' ||
    stage.stageCallbackId !== validation.stageCallbackId ||
    stage.orchestratorRunId !== input.orchestratorRunId ||
    !validation.policy ||
    typeof validation.policy !== 'object' ||
    Array.isArray(validation.policy) ||
    !Array.isArray(validation.outputArtifacts) ||
    !Array.isArray(validation.sensors) ||
    !Number.isSafeInteger(validation.validationRound ?? 0) ||
    (validation.validationRound ?? 0) < 0
  )
    throw conditionalFailure('Expected the successful dispatch and its pinned validation policy');
  // The learning prompt is once per workflow stage, never repeated per unit.
  const learningsRitual = !stage.unitSlug && learningRitualEnabled(validation.policy);
  if (input.learningsRitual !== undefined && input.learningsRitual !== learningsRitual)
    throw conditionalFailure('Learning ritual differs from pinned policy');
  const evidence = await readValidationEvidence(db, input, stage);
  if (evidence.receipts.some((row) => ['stage-approval', 'sensor-override'].includes(row.kind)))
    throw conditionalFailure('Attempt already has approval evidence');
  const evaluation = evaluateGatePreconditions({
    stage: { ...stage, outputArtifacts: validation.outputArtifacts },
    policy: validation.policy,
    attempt,
    validationRound: validation.validationRound ?? 0,
    receipts: evidence.receipts,
    events: evidence.events,
    sensorVerdicts: gateVerdicts(validation.sensors, evidence.sensors),
    producedArtifacts: evidence.heads.map((head) => head.artifactType),
    reviewVerdict: validation.reviewVerdict,
    ensembleEvidence: validation.ensembleEvidence,
    changedInputs: validation.changedInputs,
  });
  const findings = mergeFindings(input.findings ?? [], evaluation.findings);
  return {
    findings,
    ...(learningsRitual ? { learningsRitual: true } : {}),
    options: buildGateOptions({ findings, loopBackOffered: Boolean(input.loopBackTarget) }),
    validationOwnerHash: stageOwnerHash(stage),
    validationEvidenceHash: evidence.hash,
  };
}
