import { randomUUID } from 'node:crypto';
import {
  conditionalFailure,
  PlatformError,
  requireIdentifier,
  validatePlatformBinding,
} from '../contracts.js';
import { transaction } from './database.js';

/**
 * Durable signals are retried with the same message id. Receivers must dedupe
 * that id; leases are not an exactly-once delivery guarantee.
 */
export function createWorkflowOutbox(pool, binding, quorumRoute = null) {
  return {
    async claim({ leaseSeconds = 30, limit = 20, executionId, quorumOnly = false } = {}) {
      if (executionId !== undefined) requireIdentifier(executionId, 'executionId');
      if (
        !Number.isInteger(leaseSeconds) ||
        leaseSeconds < 1 ||
        leaseSeconds > 300 ||
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > 100
      )
        throw new PlatformError('INVALID_LEASE', 'Invalid outbox lease or batch size');
      const leaseId = randomUUID();
      return transaction(pool, async (db) =>
        (
          await db.query(
            `WITH pending AS (
           SELECT id FROM workflow_outbox w WHERE delivered_at IS NULL
           AND CASE WHEN w.signal_name IN ('quorum-edit-requested','quorum-edit-decided')
             THEN EXISTS (
               SELECT 1 FROM executions e JOIN process_records q USING (execution_id)
               WHERE e.execution_id=w.execution_id AND e.data->'platform'=$5::jsonb
                 AND (e.data#>>'{migration,historical}') IS DISTINCT FROM 'true'
                 AND e.project_id=w.payload->>'projectId'
                 AND e.execution_id=w.payload->>'intentId'
                 AND q.record_key='QEDIT#'||(w.payload->>'editId')
                 AND q.data->>'workflowRunId'=w.run_id
                 AND (q.data->>'dispatchRoute') IS NOT DISTINCT FROM $6::text
             )
             ELSE NOT $7::boolean END
           AND ($4::text IS NULL OR execution_id=$4)
           AND (lease_until IS NULL OR lease_until<=now()) ORDER BY created_at,id
           LIMIT $1 FOR UPDATE SKIP LOCKED
         ) UPDATE workflow_outbox o SET lease_id=$2,lease_until=now()+$3*interval '1 second',attempts=attempts+1
         FROM pending WHERE o.id=pending.id RETURNING o.*`,
            [
              limit,
              leaseId,
              leaseSeconds,
              executionId,
              validatePlatformBinding(binding),
              quorumRoute,
              quorumOnly,
            ],
          )
        ).rows.map((row) => ({
          id: row.id,
          executionId: row.execution_id,
          runId: row.run_id,
          name: row.signal_name,
          payload: row.payload,
          leaseId: row.lease_id,
        })),
      );
    },
    async acknowledge({ id, leaseId }) {
      const result = await pool.query(
        'UPDATE workflow_outbox SET delivered_at=now(),lease_id=NULL,lease_until=NULL WHERE id=$1 AND lease_id=$2 AND lease_until>now() AND delivered_at IS NULL',
        [id, leaseId],
      );
      if (!result.rowCount) throw conditionalFailure('Outbox lease expired or changed');
    },
  };
}
