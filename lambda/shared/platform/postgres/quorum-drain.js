import { PlatformError } from '../contracts.js';
import { verifyDatabase } from './database.js';

const lock = "hashtextextended('aidlc.quorum.drain', 0)";

const release = /^[0-9a-f]{64}$/;
const admission = `SELECT active_sha256 AS active FROM public.quorum_admission
  WHERE EXISTS (SELECT FROM pg_catalog.pg_trigger WHERE tgrelid='public.process_records'::regclass
    AND tgname='quorum_admission_guard' AND tgenabled IN ('O','A')
    AND tgfoid='public.check_quorum_admission()'::regprocedure)`;

async function currentRelease(db) {
  const result = await db.query(admission);
  const active = result.rows[0]?.active;
  if (result.rowCount !== 1 || (active !== null && !release.test(active)))
    throw new Error('Unable to verify Quorum admission');
  return active;
}

// Creation is the only transition from no work to an active edit. Fail a
// competing request promptly instead of queuing it across a route change.
export async function admitQuorumEdit(db, releaseSha256) {
  const { rows } = await db.query(`SELECT pg_try_advisory_xact_lock_shared(${lock}) AS admitted`);
  if (
    !rows[0].admitted ||
    (releaseSha256 !== undefined &&
      (!release.test(releaseSha256) || (await currentRelease(db)) !== releaseSha256))
  )
    throw new PlatformError('QUORUM_DRAINING', 'Quorum is draining for maintenance', 503);
  if (releaseSha256 !== undefined)
    await db.query("SELECT set_config('aidlc.quorum_release', $1, true)", [releaseSha256]);
}

// Hold one dedicated connection, not a long transaction. Each check sees a
// fresh snapshot. Never reconnect after losing the session-level lock.
export async function withQuorumDrain(pool, work, { writable = false } = {}) {
  const db = await pool.connect();
  let lost = false;
  db.on('error', () => {
    lost = true;
  });
  try {
    if (!writable) await db.query('SET default_transaction_read_only = on');
    const { rows } = await db.query(`SELECT pg_try_advisory_lock(${lock}) AS acquired`);
    if (!rows[0].acquired) throw new Error('Concurrent Quorum admission or drain');
    await verifyDatabase(db);
    async function inspect() {
      const active = await currentRelease(db);
      if (lost) throw new Error('Lost Quorum admission lock');
      return active;
    }
    async function setActive(previous, next) {
      if (
        !writable ||
        lost ||
        (next !== null && !release.test(next)) ||
        (await inspect()) !== previous
      )
        throw new Error('Unexpected Quorum admission');
      const result = await db.query(
        'UPDATE public.quorum_admission SET active_sha256=$2 WHERE active_sha256 IS NOT DISTINCT FROM $1',
        [previous, next],
      );
      if (lost || result.rowCount !== 1) throw new Error('Quorum admission changed');
    }
    async function counts() {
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
    }
    return await work(counts, inspect, writable ? setActive : undefined);
  } finally {
    // Destroying the connection releases the lock even after a query failure.
    db.release(true);
  }
}
