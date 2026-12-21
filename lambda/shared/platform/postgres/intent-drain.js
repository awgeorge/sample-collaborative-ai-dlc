import { PlatformError } from '../contracts.js';
import { verifyDatabase } from './database.js';

const drainKey = "hashtextextended('aidlc.intent.drain', 0)";

// One session owns maintenance. Closing admission survives a crash or a
// second workflow invocation. Never acquire a replacement connection here.
export async function withIntentDrain(pool, work) {
  const db = await pool.connect();
  let lost = false;
  let acquired = false;
  let released = false;
  let value;
  db.on('error', () => {
    lost = true;
  });
  try {
    const lock = await db.query(`SELECT pg_try_advisory_lock(${drainKey}) AS acquired`);
    acquired = lock.rows[0]?.acquired === true;
    if (!acquired) throw new Error('Concurrent intent admission or drain');
    await verifyDatabase(db);
    async function inspect() {
      const {
        rowCount,
        rows: [row],
      } = await db.query(
        'SELECT runs, jobs, signals, guarded, active_sha256 AS active, initialized FROM public.intent_drain_status CROSS JOIN public.intent_admission',
      );
      if (
        lost ||
        rowCount !== 1 ||
        row.guarded !== true ||
        typeof row.initialized !== 'boolean' ||
        (row.active !== null && (!row.initialized || !/^[a-f0-9]{64}$/.test(row.active))) ||
        ![row.runs, row.jobs, row.signals].every((n) => Number.isSafeInteger(n) && n >= 0)
      )
        throw new Error('Unable to verify intent admission');
      return row;
    }
    async function setActive(previous, next) {
      if (lost || (next !== null && !/^[a-f0-9]{64}$/.test(next)))
        throw new Error('Invalid intent release');
      const result = await db.query(
        'UPDATE public.intent_admission SET active_sha256=$2, initialized=initialized OR $2::text IS NOT NULL WHERE active_sha256 IS NOT DISTINCT FROM $1',
        [previous, next],
      );
      if (lost || result.rowCount !== 1) throw new Error('Intent admission changed');
    }
    value = await work(inspect, setActive);
  } finally {
    // Pool disposal starts an asynchronous disconnect. A delivery claim on
    // another session must be able to take the shared lock immediately.
    if (acquired && !lost) {
      try {
        const unlock = await db.query(`SELECT pg_advisory_unlock(${drainKey}) AS released`);
        released = unlock.rows[0]?.released === true;
      } catch {
        // Leave release unconfirmed without masking a failure from work.
      }
    }
    db.release(true);
  }
  if (lost || !released) throw new Error('Unable to confirm intent drain lock release');
  return value;
}

// The API has read access to the release identity only. Keep the shared
// fence through the run, credential inventory and outbox transaction.
export async function requireActiveIntentRelease(db, releaseSha256) {
  const fence = await db.query(`SELECT pg_try_advisory_xact_lock_shared(${drainKey}) AS acquired`);
  if (fence.rows[0].acquired) {
    const result = await db.query(`SELECT active_sha256 FROM public.intent_admission
      WHERE EXISTS (SELECT FROM pg_catalog.pg_trigger WHERE tgrelid='public.process_records'::regclass
      AND tgname='intent_admission_guard' AND tgenabled IN ('O','A')
      AND tgfoid='public.check_intent_admission()'::regprocedure)`);
    if (result.rowCount === 1 && result.rows[0].active_sha256 === releaseSha256) return;
  }
  throw new PlatformError('INTENT_DRAINING', 'No matching intent release is admitting work', 503);
}
