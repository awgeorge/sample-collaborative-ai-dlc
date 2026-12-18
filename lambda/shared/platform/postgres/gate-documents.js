import { withoutGateDraft } from '../../gate-draft.js';
import { PlatformError } from '../contracts.js';

// Only authenticated worker questions or evaluated controller reviews
// have collaborative editor state. A section mode choice never does.
export function gateDocumentKind(gate) {
  if (gate.kind === 'question' && gate.stageCallbackId) return 'sq';
  if (
    Array.isArray(gate.options) &&
    gate.options.includes('request-changes') &&
    ((gate.kind === 'validation' &&
      gate.validationEvidenceHash &&
      gate.validationOwnerHash &&
      gate.stageAttempt != null) ||
      (gate.kind === 'approval' && gate.batchEvidenceHash))
  )
    return 'review';
  return null;
}

// Retire exactly one document in the answer / cancellation / rewind
// transaction. The scope row serializes even a first claim with no lease
// yet, using the same lock order as the Yjs PostgreSQL store.
export async function retireGateDraft(db, meta, gate, now) {
  const kind = gateDocumentKind(gate);
  if (meta.intentRoute && kind) {
    const documentId =
      'intent-' + kind + '-' + meta.intentId + '-' + encodeURIComponent(gate.humanTaskId);
    const scope = 'scope#intent:' + meta.intentId;
    await db.query('INSERT INTO document_scopes(scope_id) VALUES($1) ON CONFLICT DO NOTHING', [
      scope,
    ]);
    await db.query('SELECT scope_id FROM document_scopes WHERE scope_id=$1 FOR UPDATE', [scope]);
    await db.query(
      `INSERT INTO document_leases(document_id,scope_id,data) VALUES($1,$2,$3)
       ON CONFLICT(document_id) DO UPDATE SET data =
       (document_leases.data - 'ownerId' - 'ownerAddress' - 'leaseToken' - 'leaseUntil') || EXCLUDED.data`,
      [documentId, scope, { documentId, deletedAt: now }],
    );
  }
  return withoutGateDraft(gate);
}

// Blob deletion is retryable and never blocks a decision. A deleted document
// cannot renew or checkpoint. Keep its tombstone to fence late claims.
export async function cleanupGateDrafts(pool, blobs) {
  const { rows } = await pool.query(
    `SELECT document_id,scope_id,data->>'snapshotKey' AS ref FROM document_leases
     WHERE (document_id LIKE 'intent-sq-%' OR document_id LIKE 'intent-review-%')
       AND data->>'deletedAt' IS NOT NULL
       AND data->>'snapshotKey' IS NOT NULL
     ORDER BY data->>'deletedAt' LIMIT 50`,
  );
  let failed = false;
  for (const { document_id, scope_id, ref } of rows) {
    try {
      await blobs.remove({ projectId: 'collaboration', intentId: scope_id }, ref);
      await pool.query(
        `UPDATE document_leases SET data=data - 'snapshotKey' - 'snapshotBytes' - 'snapshotVersion'
         WHERE document_id=$1 AND data->>'deletedAt' IS NOT NULL AND data->>'snapshotKey'=$2`,
        [document_id, ref],
      );
    } catch {
      failed = true;
    }
  }
  if (failed)
    throw new PlatformError(
      'GATE_DRAFT_CLEANUP_PENDING',
      'Gate draft checkpoint cleanup remains pending',
      503,
    );
}
