import { createHash } from 'node:crypto';
import { selectCurrentArtifactHeads } from '../../artifact-identity.js';
import {
  effectiveSkeleton,
  skeletonCeremonyDisabled,
  skeletonProblem,
  unitCompletion,
} from '../../unit-completion.js';
import { canonicalJson } from '../../workflow-checkpoint.js';
import { batchGateOptions } from '../../workflow-decisions.js';
import { buildEventRow } from '../../v2-process-keys.js';
import { offeredValidationChoice } from '../../validation-approval.js';
import { conditionalFailure, requireFields } from '../contracts.js';
import { readArtifactEntries } from './artifact-rows.js';

const digest = (value) => createHash('sha256').update(canonicalJson(value)).digest('hex');
const index = (value) => Number.isSafeInteger(value) && value >= 0;

// The caller holds the execution lock. Check the current wave and all earlier
// waves, without making a later, legitimately pending unit block this review.
async function batchEvidence(db, meta, sectionIndex, batchIndex, skeleton) {
  if (meta.executionId !== meta.intentId) return null;
  const { rows } = await db.query(
    `SELECT data FROM process_records WHERE execution_id=$1 AND
     (record_key='UNITPLAN' OR ((record_key LIKE 'UNIT#%' OR record_key LIKE 'UNITPR#%')
      AND data->>'sectionIndex'=$2)) ORDER BY record_key`,
    [meta.executionId, String(sectionIndex)],
  );
  const records = rows.map((row) => row.data);
  const plan = records.find((row) => row.sk === 'UNITPLAN');
  if (!plan?.units?.length) return null;
  const slugs = plan.units.map((unit) => unit.slug);
  const waves = plan.batches?.length ? plan.batches : [slugs];
  const order = waves.flat();
  if (
    (!skeleton && (!Array.isArray(waves[batchIndex]) || !waves[batchIndex].length)) ||
    (skeleton && (effectiveSkeleton(plan) !== skeleton || skeletonProblem(plan, skeleton))) ||
    order.length !== slugs.length ||
    new Set(order).size !== order.length ||
    new Set(slugs).size !== slugs.length ||
    slugs.some((slug) => !order.includes(slug))
  )
    return null;
  // A solo increment is already reviewed. Leave it in the integration
  // checks, but never send it back for a sibling's batch revision.
  const decision = plan.autonomyDecision;
  const reviewed =
    decision?.sectionIndex === sectionIndex && decision.skeletonTaskId
      ? effectiveSkeleton(plan)
      : null;
  const unitSlugs = skeleton ? [skeleton] : waves[batchIndex].filter((slug) => slug !== reviewed);
  if (!unitSlugs.length || (!skeleton && plan.autonomyMode === 'autonomous')) return null;
  const through = new Set(skeleton ? [skeleton] : waves.slice(0, batchIndex + 1).flat());
  const units = records.filter((row) => row.sk.startsWith('UNIT#') && through.has(row.slug));
  const unitPrs = records.filter(
    (row) => row.sk.startsWith('UNITPR#') && through.has(row.unitSlug ?? row.slug),
  );
  const completion = unitCompletion({ meta, unitPlan: plan, units, unitPrs }, [sectionIndex]);
  if (skeleton && completion.integrated !== 1) return null;
  if (completion.unresolved.some((row) => through.has(row.slug))) return null;
  // A legacy MERGED label alone cannot establish repository coverage for a new approval.
  if (
    meta.repos?.length &&
    meta.prStrategy !== 'pr-per-unit' &&
    units.some((row) => row.state === 'MERGED' && !Array.isArray(row.integrationResults))
  )
    return null;
  // A parked review allows human and Quorum edits. Bind the current
  // revisions, content hashes and stale markers under the same execution
  // lock as those writers, without loading document bodies.
  const heads = selectCurrentArtifactHeads(
    (await readArtifactEntries(db, meta)).map((row) => row.view),
    meta.intentId,
  ).filter((head) => head.section_index === sectionIndex && through.has(head.unit_slug));
  return {
    unitSlugs,
    planHash: digest(plan),
    evidenceHash: digest({
      plan,
      units,
      unitPrs,
      repos: meta.repos,
      prStrategy: meta.prStrategy,
      ...(heads.length ? { heads } : {}),
    }),
  };
}

export function sectionSkeletonEnabled(sectionIndex, sectionStages) {
  if (
    !index(sectionIndex) ||
    !Array.isArray(sectionStages) ||
    !sectionStages.length ||
    sectionStages.some((stage) => stage?.parallelSection !== sectionIndex)
  )
    throw conditionalFailure('Expected pinned stages from this parallel section');
  return !skeletonCeremonyDisabled(sectionStages);
}

export async function prepareBatch(db, meta, input) {
  // The walking skeleton is a solo review that parks the whole execution.
  // Pending siblings in its topological wave are deliberately outside this gate.
  const solo = input.skeleton !== undefined;
  const review = solo ? input.skeleton : input.batch;
  requireFields(review, ['revision', 'unitPlan', solo ? 'sectionStages' : 'batchIndex']);
  const { batchIndex, revision = 0, unitPlan, sectionStages } = review;
  if (
    input.kind !== 'approval' ||
    (solo
      ? !input.unitSlug || !sectionSkeletonEnabled(input.sectionIndex, sectionStages)
      : input.unitSlug != null || !index(batchIndex)) ||
    input.laneGate ||
    input.stageInstanceId != null ||
    input.options != null ||
    input.detail != null ||
    input.findings != null ||
    input.loopBackTarget != null ||
    !index(input.sectionIndex) ||
    !index(revision) ||
    !unitPlan
  )
    throw conditionalFailure('Expected a section batch and its captured unit plan');
  const state = await batchEvidence(db, meta, input.sectionIndex, batchIndex, input.unitSlug);
  if (!state || state.planHash !== digest(unitPlan))
    throw conditionalFailure('The batch is incomplete or its unit plan changed');
  return {
    batchEvidenceHash: state.evidenceHash,
    options: batchGateOptions(revision),
    detail: {
      ...(solo ? { walkingSkeleton: true } : { batchIndex }),
      revision,
      unitSlugs: state.unitSlugs,
    },
  };
}

export async function batchDecision(db, meta, gate, answer = gate) {
  const choice = offeredValidationChoice(gate, answer);
  if (!choice || choice === 'request-changes') return choice;
  const current = await batchEvidence(
    db,
    meta,
    gate.sectionIndex,
    gate.detail.batchIndex,
    gate.unitSlug,
  );
  return current?.evidenceHash === gate.batchEvidenceHash ? choice : null;
}

export function batchEvent(gate, choice, eventId, now) {
  const revision = choice === 'request-changes';
  const subject = gate.unitSlug ? 'skeleton' : 'batch';
  const label = gate.unitSlug
    ? 'Walking skeleton ' + gate.unitSlug
    : 'Batch ' + (gate.detail.batchIndex + 1);
  return buildEventRow({
    executionId: gate.executionId,
    eventId,
    now,
    sectionIndex: gate.sectionIndex,
    unitSlug: gate.unitSlug,
    type: 'v2.units.' + subject + (revision ? '_revision_requested' : '_approved'),
    actor: gate.answeredByName ?? gate.answeredBy,
    summary: `${label} of section ${gate.sectionIndex}: ${choice}`,
    detail: {
      ...gate.detail,
      humanTaskId: gate.humanTaskId,
      choice,
      decidedBy: gate.answeredBy,
      boundDigest: gate.batchEvidenceHash,
    },
  });
}
