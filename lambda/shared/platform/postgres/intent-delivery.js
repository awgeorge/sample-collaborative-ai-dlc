import { resumeTrace, unobserved } from '../telemetry.js';
import { queueIssue, reconcileIssue } from './intent-tracker.js';
import { deliveryStatus } from '../../final-delivery-view.js';
import { newDeliveryMarker } from '../../delivery-marker.js';
import { deliveryKey } from '../../v2-process-keys.js';
import { conditionalFailure } from '../contracts.js';
import { intentGitBranch } from '../intent-github.js';
import { transaction } from './database.js';
import { authorizeGitHub, requireDeliveryCheck } from './intent-github.js';

const later = (now, ms) => new Date(Date.parse(now) + ms).toISOString();
const integrated = (r) =>
  r.status === 'no_change' || (r.status === 'succeeded' && r.prState === 'merged');
const cleaned = (r) => ['retained', 'removed'].includes(r.cleanup);

function targets(run) {
  const { pins, heads } = run.github;
  return run.plan.github.map((binding, i) => {
    const { projectId, repo, baseBranch } = binding;
    const pin = pins[i],
      head = heads[i];
    if (
      projectId !== run.scope.projectId ||
      pin.repo !== repo ||
      head.repo !== repo ||
      run.github.pending
    )
      throw conditionalFailure();
    requireDeliveryCheck(run, binding, head);
    return {
      repoId: repo,
      provider: 'github',
      branch: intentGitBranch(run.scope),
      baseBranch,
      headSha: head.sha,
      retryable: false,
      status: pin.tree === head.tree ? 'no_change' : 'pending',
    };
  });
}

// Unit names are never discovered by listing prefixes. Only successful
// publications belonging to this exact run can authorize a deletion.
async function unitRefs(db, ticket, row) {
  const result = await db.query(
    "SELECT data FROM process_records WHERE execution_id=$1 AND starts_with(record_key,'INTENT_GIT#') AND data->>'orchestratorRunId'=$2",
    [ticket.executionId, ticket.orchestratorRunId],
  );
  const units = [];
  for (const { data } of result.rows) {
    const receipt = data.integrationResults[ticket.cursor];
    if (receipt.repo !== row.repoId || receipt.branch !== row.branch || !receipt.merged)
      throw conditionalFailure();
    if (receipt.unit) units.push(receipt.unit);
  }
  return units;
}

// One repository per timer claim. A full pass must establish delivery in
// every repository before the first cleanup claim becomes eligible.
function advance(record, now, issue) {
  const rows = record.repositories;
  const phase = record.phase;
  record.updatedAt = now;
  record.status = rows.some((r) => r.status === 'pending') ? 'in_progress' : deliveryStatus(rows);
  record.lease = null;
  let next = record.cursor + 1;
  const cleanup = phase === 'cleanup';
  const pending = (r) => (cleanup ? !cleaned(r) : r.status !== 'no_change');
  while (next < rows.length && !pending(rows[next])) next++;
  if (next < rows.length) {
    record.cursor = next;
    record.availableAt = now;
    return;
  }
  record.cursor = rows.findIndex(pending);
  record.availableAt = later(now, 60000);
  if (cleanup) {
    if (rows.every(cleaned)) {
      record.phase = 'complete';
      delete record.availableAt;
    }
  } else if (rows.every(integrated)) {
    record.phase = 'cleanup';
    record.cursor = 0;
    record.availableAt = now;
  } else {
    record.phase = record.status === 'succeeded' ? 'tracking' : 'publishing';
  }
  if (!cleanup && issue) queueIssue(record, now);
}

export function createIntentDelivery({ pool, binding, load, read, put, ids, clock }) {
  async function begin(db, run) {
    const { scope } = run;
    const repositories = targets(run);
    const cursor = repositories.findIndex((r) => r.status === 'pending');
    const now = clock();
    await put(
      db,
      {
        ...deliveryKey(scope.intentId, scope.orchestratorRunId),
        executionId: scope.intentId,
        orchestratorRunId: scope.orchestratorRunId,
        scope,
        hostedGitHub: true,
        repositories,
        cursor: Math.max(0, cursor),
        status: cursor < 0 ? 'no_change' : 'in_progress',
        phase: cursor < 0 ? 'cleanup' : 'publishing',
        updatedAt: now,
        availableAt: now,
      },
      true,
    );
  }

  const readyDelivery = `FROM process_records p JOIN executions e USING (execution_id)
         WHERE starts_with(p.record_key,'DELIVERY#') AND p.data->>'hostedGitHub'='true'
         AND p.data#>>'{scope,route}'=$1 AND p.data->>'availableAt'<=$2
         AND e.data->'platform'=$3::jsonb AND e.status='SUCCEEDED'
         AND e.data#>>'{migration,historical}' IS DISTINCT FROM 'true'
         AND p.data->>'executionId'=p.execution_id AND p.data->>'sk'=p.record_key
         AND p.record_key='DELIVERY#'||(e.data->>'orchestratorRunId')`;

  // A tracking pass is only overdue after its scheduled recheck time.
  async function pending(route) {
    const { rows } = await pool.query(
      `SELECT count(*)::float8 AS depth,
        greatest(0, extract(epoch FROM $2::text::timestamptz - min(p.data->>'availableAt')::timestamptz))::float8 AS "oldestSeconds"
        ${readyDelivery}`,
      [route, clock(), binding],
    );
    return rows[0];
  }

  function claim(route) {
    return transaction(pool, async (db) => {
      const now = clock();
      const fence = await db.query(
        "SELECT pg_try_advisory_xact_lock_shared(hashtextextended('aidlc.intent.drain',0)) AS acquired",
      );
      if (!fence.rows[0].acquired) return;
      const { rows } = await db.query(
        `SELECT p.data ${readyDelivery}
         ORDER BY p.data->>'availableAt',p.execution_id LIMIT 1 FOR UPDATE OF e,p SKIP LOCKED`,
        [route, now, binding],
      );
      if (!rows.length) return;
      return put(db, { ...rows[0].data, lease: ids(), availableAt: later(now, 180000) });
    });
  }

  function owned(ticket, action) {
    return transaction(pool, async (db) => {
      const { meta, run } = await load(db, ticket.scope);
      const record = await read(ticket.executionId, ticket.sk, db);
      if (
        !record ||
        record.lease !== ticket.lease ||
        record.availableAt <= clock() ||
        meta.status !== 'SUCCEEDED' ||
        meta.orchestratorRunId !== ticket.orchestratorRunId ||
        run?.plan.githubDelivery !== 1 ||
        ticket.scope.intentId !== ticket.executionId ||
        ticket.scope.orchestratorRunId !== ticket.orchestratorRunId
      )
        throw conditionalFailure();
      const row = record.repositories[record.cursor];
      const expected = targets(run)[record.cursor];
      if (
        row.repoId !== expected.repoId ||
        row.headSha !== expected.headSha ||
        row.branch !== expected.branch ||
        row.baseBranch !== expected.baseBranch ||
        (row.status === 'no_change') !== (expected.status === 'no_change')
      )
        throw conditionalFailure();
      resumeTrace(run);
      return action({ db, meta, run, record, row });
    });
  }

  async function reconcile(route, provider, telemetry = unobserved) {
    const ticket = await telemetry.run('github.claim', () => claim(route));
    if (!ticket) return 'idle';
    return telemetry.run('github.delivery', () => reconcileTicket(ticket, provider));
  }

  async function reconcileTicket(ticket, provider) {
    if (ticket.tracker?.due) return reconcileIssue({ ticket, owned, provider, put, clock, ids });
    const cleaning = ticket.phase === 'cleanup';
    const beforeWrite = () =>
      owned(ticket, async (context) => {
        const { db, record, row } = context;
        await authorizeGitHub(context);
        const now = clock();
        if (!cleaning) {
          row.deliveryMarker ??= newDeliveryMarker();
          row.createRequestedAt ??= now;
        }
        record.availableAt = later(now, 180000);
        await put(db, record);
        return row.deliveryMarker;
      });
    let outcome;
    try {
      const {
        target,
        row: current,
        units,
      } = await owned(ticket, async (context) => {
        const { db, record, run, row } = context;
        await authorizeGitHub(context);
        if (cleaning && !record.repositories.every(integrated)) throw conditionalFailure();
        return {
          target: run.plan.github[record.cursor],
          row,
          units: cleaning && (await unitRefs(db, ticket, row)),
        };
      });
      outcome = cleaning
        ? { cleanup: await provider.cleanup(target, current, units, beforeWrite) }
        : await provider.publish(target, current, beforeWrite);
    } catch {
      // Failed reads and lost writes both require fresh provider evidence.
      // Never persist a raw exception, token, transport URL or response body.
      outcome = cleaning
        ? { cleanup: 'retry' }
        : {
            status: 'uncertain',
            reason: 'GitHub delivery could not be verified. The controller will check again.',
          };
    }
    return owned(ticket, async ({ db, record, row, run }) => {
      if (!cleaning) {
        delete row.prState;
        delete row.draft;
        delete row.reason;
      }
      Object.assign(row, outcome);
      if (row.pr) row.prMatch = true;
      advance(record, clock(), run.plan.githubIssue);
      await put(db, record);
      return row.status === 'uncertain' || row.cleanup === 'retry' ? 'retry' : 'done';
    });
  }
  return { begin, pending, reconcile };
}
