import { stageInstanceId } from '../../v2-execution-plan.js';
import { pruneOutputArtifactsForUnit } from '../../unit-kind-pruning.js';
import { conditionalFailure } from '../contracts.js';

// A callback identifies a single cursor inside the locked controller record.
// Older, sequential runs store the cursor directly on that record.
export function cursorFor(run, callback) {
  if (!run?.section) return run;
  return run.section.lanes.find((lane) => lane.state === 'RUNNING' && lane.callback === callback);
}

export function stageFor(run, cursor = run) {
  const stage = run.plan.stages[cursor.index];
  if (!cursor.slug) {
    if (stage.parallelSection != null) throw conditionalFailure('Missing unit for parallel stage');
    return stage;
  }
  const sectionIndex = run.section.index;
  if (stage.parallelSection !== sectionIndex) throw conditionalFailure();
  return {
    ...stage,
    unitSlug: cursor.slug,
    sectionIndex,
    stageInstanceId: stageInstanceId(run.plan.namespace, stage.stageId, cursor.slug, sectionIndex),
    outputArtifacts: pruneOutputArtifactsForUnit(
      stage.outputArtifacts,
      stage.producesKinds,
      cursor.kind,
    ).outputs,
  };
}

export function sameLane(stage, row) {
  return (
    (stage.unitSlug ?? null) === (row.unitSlug ?? null) &&
    (stage.sectionIndex ?? null) === (row.sectionIndex ?? null)
  );
}
