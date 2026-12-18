import { HUMAN_TASK_ANSWER_STATUSES } from '../../v2-process-keys.js';
import { activeQuorumEdit, editBlockReason } from '../../artifact-impact.js';
import { QUORUM_PHASE_HOURS } from '../../quorum-edit-timing.js';
import {
  PlatformError,
  requireFields,
  requireIdentifier,
  validatePlatformBinding,
} from '../contracts.js';

// Run under the execution lock shared by gate answers, starts and edits.
// Read just the lifecycle state. A plan can contain many documents.
export async function checkEditWindow(db, meta, { editing = false } = {}) {
  const { rows } = await db.query(
    "SELECT data->>'state' AS state FROM process_records WHERE execution_id=$1 AND record_key LIKE 'QEDIT#%'",
    [meta.executionId],
  );
  if (editing && editBlockReason({ meta }) === 'execution_active')
    throw new PlatformError(
      'execution_active',
      'Wait for the stage to park or finish before editing',
      409,
    );
  if (editing) await checkPendingResume(db, meta);
  if (activeQuorumEdit(rows))
    throw new PlatformError(
      'quorum_edit_active',
      'A Quorum edit is in progress for this intent',
      409,
    );
}

export async function checkPendingResume(db, meta) {
  // An answered wait can still be parked while its signal is in flight.
  // Starting an edit here would block consumption of that saved answer.
  if (['WAITING', 'RUNNING'].includes(meta.status)) {
    const pending = await db.query(
      `SELECT 1 FROM process_records WHERE execution_id=$1 AND record_key LIKE 'HUMAN#%'
               AND data->>'status'=ANY($2::text[]) AND data->>'callbackConsumedAt' IS NULL
               AND (data->>'humanTaskId'=$3 OR
                    (data->>'orchestratorRunId'=$4 AND data->>'laneGate'='true'))
             LIMIT 1`,
      [
        meta.executionId,
        HUMAN_TASK_ANSWER_STATUSES,
        meta.pendingHumanTaskId,
        meta.orchestratorRunId,
      ],
    );
    if (pending.rowCount)
      throw new PlatformError('gate_resume_pending', 'A gate answer is waiting to resume', 409);
  }
}

// Recovery after a missed wake-up. This is only a shortlist. The activity
// rechecks the binding, edit, phase and clock under the execution lock.
export async function dueQuorumEdits(pool, binding, now, options = {}, route = null) {
  requireFields(options, ['limit', 'projectId']);
  const { limit = 20, projectId = null } = options;
  if (projectId !== null) requireIdentifier(projectId, 'projectId');
  if (!Number.isInteger(limit) || limit < 1 || limit > 100)
    throw new PlatformError('INVALID_LIMIT', 'Expected 1 to 100 edits');
  const cutoffs = Object.fromEntries(
    Object.entries(QUORUM_PHASE_HOURS).map(([state, hours]) => [
      state,
      new Date(Date.parse(now) - hours * 3600_000).toISOString(),
    ]),
  );
  const { rows } = await pool.query(
    `SELECT e.project_id AS "projectId", e.execution_id AS "intentId",
            q.data->>'editId' AS "editId", q.data->>'workflowRunId' AS "runId"
       FROM process_records q JOIN executions e USING (execution_id)
      WHERE q.record_key LIKE 'QEDIT#%' AND q.data->>'workflowRunId' IS NOT NULL
        AND e.data->'platform'=$1::jsonb AND e.data->>'intentId'=e.execution_id
        AND (e.data#>>'{migration,historical}') IS DISTINCT FROM 'true'
        AND ($2::text IS NULL OR e.project_id=$2)
        AND (q.data->>'dispatchRoute') IS NOT DISTINCT FROM $5::text
        AND q.data->>'updatedAt' <= ($3::jsonb->>(q.data->>'state'))
      ORDER BY q.data->>'updatedAt',q.execution_id,q.record_key LIMIT $4`,
    [validatePlatformBinding(binding), projectId, cutoffs, limit, route],
  );
  return rows;
}
