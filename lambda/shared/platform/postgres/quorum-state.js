import { activeQuorumEdit, editBlockReason } from '../../artifact-impact.js';
import { PlatformError } from '../contracts.js';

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
  if (activeQuorumEdit(rows))
    throw new PlatformError(
      'quorum_edit_active',
      'A Quorum edit is in progress for this intent',
      409,
    );
}
