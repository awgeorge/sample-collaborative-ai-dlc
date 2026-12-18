import { verifyDatabase } from './database.js';

// One session owns maintenance. Closing admission survives a crash or a
// second workflow invocation. Never acquire a replacement connection here.
export async function withIntentDrain(pool, work) {
  const db = await pool.connect();
  let lost = false;
  db.on('error', () => {
    lost = true;
  });
  try {
    const lock = await db.query(
      "SELECT pg_try_advisory_lock(hashtextextended('aidlc.intent.drain', 0)) AS acquired",
    );
    if (!lock.rows[0]?.acquired) throw new Error('Concurrent intent admission or drain');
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
    return await work(inspect, setActive);
  } finally {
    db.release(true);
  }
}
