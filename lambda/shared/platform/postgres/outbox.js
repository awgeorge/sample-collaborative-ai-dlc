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
    async claim({
      leaseSeconds = 30,
      limit = 20,
      executionId,
      quorumOnly = false,
      intentRoute = null,
    } = {}) {
      if (intentRoute !== null) requireIdentifier(intentRoute, 'intentRoute');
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
           SELECT w.id, e.project_id, CASE WHEN w.signal_name IN ('quorum-edit-requested','quorum-edit-decided')
             THEN q.data->>'traceparent' ELSE r.data->>'traceparent' END AS traceparent FROM workflow_outbox w JOIN executions e USING(execution_id)
           LEFT JOIN process_records r ON r.execution_id=w.execution_id AND r.record_key='INTENT#'||w.run_id
           LEFT JOIN process_records q ON q.execution_id=w.execution_id AND q.record_key='QEDIT#'||(w.payload->>'editId')
           WHERE w.delivered_at IS NULL
           AND CASE WHEN $8::text IS NOT NULL THEN
             NOT $7::boolean AND w.signal_name IN ('intent-start','intent-cancelled','intent-stage-completed','human-task-answered')
             AND e.data->'platform'=$5::jsonb AND (e.data#>>'{migration,historical}') IS DISTINCT FROM 'true'
             AND r.data#>>'{scope,route}'=$8 AND r.data#>>'{scope,projectId}'=e.project_id
             AND r.data#>>'{scope,intentId}'=e.execution_id AND r.data#>>'{scope,orchestratorRunId}'=w.run_id
           WHEN w.signal_name IN ('quorum-edit-requested','quorum-edit-decided')
             THEN (
               e.data->'platform'=$5::jsonb
                 AND (e.data#>>'{migration,historical}') IS DISTINCT FROM 'true'
                 AND e.project_id=w.payload->>'projectId'
                 AND e.execution_id=w.payload->>'intentId'
                 AND q.data->>'workflowRunId'=w.run_id
                 AND (q.data->>'dispatchRoute') IS NOT DISTINCT FROM $6::text
             )
             ELSE NOT $7::boolean AND r.record_key IS NULL AND w.signal_name NOT IN ('intent-start','intent-cancelled','intent-stage-completed') END
           AND ($4::text IS NULL OR w.execution_id=$4)
           AND (lease_until IS NULL OR lease_until<=now()) ORDER BY w.created_at,w.id
           LIMIT $1 FOR UPDATE OF w SKIP LOCKED
         ) UPDATE workflow_outbox o SET lease_id=$2,lease_until=now()+$3*interval '1 second',attempts=attempts+1
         FROM pending WHERE o.id=pending.id RETURNING o.*,pending.project_id,pending.traceparent`,
            [
              limit,
              leaseId,
              leaseSeconds,
              executionId,
              validatePlatformBinding(binding),
              quorumRoute,
              quorumOnly,
              intentRoute,
            ],
          )
        ).rows.map((row) => ({
          id: row.id,
          executionId: row.execution_id,
          runId: row.run_id,
          name: row.signal_name,
          payload: intentRoute ? { ...row.payload, projectId: row.project_id } : row.payload,
          leaseId: row.lease_id,
          ...(row.traceparent && { traceparent: row.traceparent }),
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
