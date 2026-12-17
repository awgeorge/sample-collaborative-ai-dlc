import { PlatformError } from '../contracts.js';
import { verifyDatabase } from './database.js';

const lock = "hashtextextended('aidlc.quorum.drain', 0)";

// Creation is the only transition from no work to an active edit. Fail a
// competing request promptly instead of queuing it across a route change.
export async function admitQuorumEdit(db) {
  const { rows } = await db.query(`SELECT pg_try_advisory_xact_lock_shared(${lock}) AS admitted`);
  if (!rows[0].admitted)
    throw new PlatformError('QUORUM_DRAINING', 'Quorum is draining for maintenance', 503);
}

// Hold one dedicated connection, not a long transaction. Each check sees a
// fresh snapshot. Never reconnect after losing the session-level lock.
export async function withQuorumDrain(pool, work) {
  const db = await pool.connect();
  let lost = false;
  db.on('error', () => {
    lost = true;
  });
  try {
    await db.query('SET default_transaction_read_only = on');
    const { rows } = await db.query(`SELECT pg_try_advisory_lock(${lock}) AS acquired`);
    if (!rows[0].acquired) throw new Error('Concurrent Quorum admission or drain');
    await verifyDatabase(db);
    return await work(async () => {
      const result = await db.query(
        'SELECT edits, signals, dispatches FROM public.quorum_drain_status',
      );
      if (
        lost ||
        result.rowCount !== 1 ||
        !Object.values(result.rows[0]).every((n) => Number.isSafeInteger(n) && n >= 0)
      )
        throw new Error('Unable to verify Quorum work');
      return result.rows[0];
    });
  } finally {
    // Destroying the connection releases the lock even after a query failure.
    db.release(true);
  }
}
