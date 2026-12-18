import { randomUUID } from 'node:crypto';
import {
  conditionalFailure,
  PlatformError,
  requireIdentifier,
  validatePlatformBinding,
} from '../contracts.js';
import { transaction } from './database.js';

// Both the read-only queue snapshot and leasing must select exactly the same
// deployment, route and live execution. Never lock or lease work to count it.
const readySignals = `FROM workflow_outbox w JOIN executions e USING(execution_id)
  LEFT JOIN process_records r ON r.execution_id=w.execution_id AND r.record_key='INTENT#'||w.run_id
  LEFT JOIN process_records q ON q.execution_id=w.execution_id AND q.record_key='QEDIT#'||(w.payload->>'editId')
  WHERE w.delivered_at IS NULL
  AND CASE WHEN $5::text IS NOT NULL THEN
    NOT $4::boolean AND w.signal_name IN ('intent-start','intent-cancelled','intent-stage-completed','human-task-answered')
    AND e.data->'platform'=$2::jsonb AND (e.data#>>'{migration,historical}') IS DISTINCT FROM 'true'
    AND r.data#>>'{scope,route}'=$5 AND r.data#>>'{scope,projectId}'=e.project_id
    AND r.data#>>'{scope,intentId}'=e.execution_id AND r.data#>>'{scope,orchestratorRunId}'=w.run_id
  WHEN w.signal_name IN ('quorum-edit-requested','quorum-edit-decided')
    THEN (
      e.data->'platform'=$2::jsonb
        AND (e.data#>>'{migration,historical}') IS DISTINCT FROM 'true'
        AND e.project_id=w.payload->>'projectId'
        AND e.execution_id=w.payload->>'intentId'
        AND q.data->>'workflowRunId'=w.run_id
        AND (q.data->>'dispatchRoute') IS NOT DISTINCT FROM $3::text
    )
    ELSE NOT $4::boolean AND r.record_key IS NULL AND w.signal_name NOT IN ('intent-start','intent-cancelled','intent-stage-completed') END
  AND ($1::text IS NULL OR w.execution_id=$1)
  AND (lease_until IS NULL OR lease_until<=now())`;

/**
 * Durable signals are retried with the same message id. Receivers must dedupe
 * that id; leases are not an exactly-once delivery guarantee.
 */
export function createWorkflowOutbox(pool, binding, quorumRoute = null) {
  const filters = ({ executionId, quorumOnly = false, intentRoute = null }) => [
    executionId,
    validatePlatformBinding(binding),
    quorumRoute,
    quorumOnly,
    intentRoute,
  ];
  return {
    async pending(options) {
      const { rows } = await pool.query(
        `SELECT count(*)::float8 AS depth,
          greatest(0, extract(epoch FROM now() - min(w.created_at)))::float8 AS "oldestSeconds"
          ${readySignals}`,
        filters(options),
      );
      return rows[0];
    },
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
             THEN q.data->>'traceparent' ELSE r.data->>'traceparent' END AS traceparent ${readySignals} ORDER BY w.created_at,w.id
           LIMIT $6 FOR UPDATE OF w SKIP LOCKED
         ) UPDATE workflow_outbox o SET lease_id=$7,lease_until=now()+$8*interval '1 second',attempts=attempts+1
         FROM pending WHERE o.id=pending.id RETURNING o.*,pending.project_id,pending.traceparent`,
            [...filters({ executionId, quorumOnly, intentRoute }), limit, leaseId, leaseSeconds],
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
