import { buildStageRow } from '../../v2-process-keys.js';
import { intentKey } from '../intent-workflow.js';

export async function archiveRecord(db, put, scope, prior, restartId, now) {
  await put(
    db,
    {
      executionId: scope.intentId,
      sk: 'INTENT_ARCHIVE#' + intentKey(scope, restartId, prior.sk),
      prior,
      supersededAt: now,
      supersededBy: restartId,
    },
    true,
  );
}

// Batch revisions and a full rewind both replace the attempt and remove
// the old callback, approval and CLI thread in the same locked transaction.
export async function resetStage(db, put, scope, prior, restartId, now, keepRefs = false) {
  await archiveRecord(db, put, scope, prior, restartId, now);
  const { stageId, stageInstanceId, unitSlug, sectionIndex, executionId, phase } = prior;
  await put(db, {
    ...buildStageRow({
      stageId,
      stageInstanceId,
      unitSlug,
      sectionIndex,
      executionId,
      phase,
      attempt: prior.attempt + 1,
      now,
      pendingCodeCommitRefs: keepRefs ? prior.pendingCodeCommitRefs : null,
    }),
    orchestratorRunId: scope.orchestratorRunId,
  });
}
