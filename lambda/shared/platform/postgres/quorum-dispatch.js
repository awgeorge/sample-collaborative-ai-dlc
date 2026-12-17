import { createHash, randomUUID } from 'node:crypto';
import { conditionalFailure, requireFields } from '../contracts.js';
import { quorumDispatchKey, quorumScope } from '../quorum-signals.js';

const hash = (value) => createHash('sha256').update(value).digest('hex');
const fields = ['scope', 'phase', 'artifactId', 'attempt', 'idempotencyKey', 'model', 'prompt'];
const unavailable = () => conditionalFailure('Quorum dispatch is no longer available');

function checkRequest(request, edit) {
  const { phase, artifactId, attempt, idempotencyKey, model, prompt } = request;
  const target =
    artifactId === edit.artifactId ||
    (phase === 'APPLYING' &&
      edit.approvedArtifactIds.includes(artifactId) &&
      edit.plan.items.some((item) => item.artifactId === artifactId && item.action === 'update'));
  if (
    !target ||
    !(attempt === 1 || (phase === 'APPLYING' && attempt === 2)) ||
    idempotencyKey !== quorumDispatchKey(request) ||
    model !== edit.dispatchModel ||
    typeof prompt !== 'string' ||
    !prompt ||
    Buffer.byteLength(prompt) > 2 * 1024 * 1024
  )
    throw unavailable();
  return hash(prompt);
}

function boundedResult(result) {
  if (result?.ok === false) return { ok: false };
  if (
    result?.ok !== true ||
    typeof result.text !== 'string' ||
    !result.text.trim() ||
    result.text.includes('\0') ||
    Buffer.byteLength(result.text) > 256 * 1024
  )
    return { ok: false };
  return { ok: true, text: result.text };
}

// All transitions take the same execution lock as a decision, timeout or
// publication. The model and credential broker run outside this transaction.
export function createQuorumDispatchActivities({ withEditor, clock, deadline }) {
  const locked = async (request, operation) => {
    const scope = quorumScope(request.scope);
    if (!['PLANNING', 'APPLYING'].includes(request.phase)) throw unavailable();
    const outcome = await withEditor(
      scope,
      request.phase,
      async (db, edit, _state, _meta, account) => {
        const requestHash = checkRequest(request, edit);
        const key = [scope.intentId, edit.sk, request.idempotencyKey];
        const {
          rows: [row],
        } = await db.query(
          'SELECT * FROM quorum_dispatches WHERE execution_id=$1 AND record_key=$2 AND dispatch_key=$3 FOR UPDATE',
          key,
        );
        if (row && row.request_hash !== requestHash) throw unavailable();
        const now = Date.parse(clock());
        const due = deadline(edit);
        if (now >= due) throw unavailable();
        return operation({ db, key, row, now, due, requestHash, account });
      },
    );
    if (!outcome) throw unavailable();
    return outcome;
  };
  const claimed = async (grant, operation) => {
    requireFields(grant, [...fields, 'claimId']);
    return locked(grant, (context) => {
      const { row, now } = context;
      if (
        !row ||
        row.claim_hash !== hash(grant.claimId) ||
        row.expires_at.getTime() <= now ||
        row.result
      )
        throw unavailable();
      return operation(context);
    });
  };

  return {
    async reserveQuorumDispatch(request, timeoutMs) {
      requireFields(request, fields);
      if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300_000)
        throw unavailable();
      return locked(request, async ({ db, key, row, now, due, requestHash }) => {
        if (row?.result) return { result: row.result };
        if (row && row.expires_at.getTime() > now) throw unavailable();
        // The provider might have run before a crash. Never infer that a
        // missing response means it is safe to bill the same attempt again.
        if (row?.started) return { result: { ok: false } };
        const claimId = randomUUID();
        const expiresAt = Math.min(now + timeoutMs, due);
        await db.query(
          `INSERT INTO quorum_dispatches(execution_id,record_key,dispatch_key,request_hash,claim_hash,expires_at)
           VALUES ($1,$2,$3,$4,$5,$6)
           ON CONFLICT (execution_id,record_key,dispatch_key) DO UPDATE
             SET claim_hash=excluded.claim_hash,expires_at=excluded.expires_at`,
          [...key, requestHash, hash(claimId), new Date(expiresAt)],
        );
        return { grant: { ...request, claimId }, timeoutMs: expiresAt - now };
      });
    },
    authorizeQuorumInvocation(grant) {
      return claimed(grant, ({ row, account }) => {
        if (row.started) throw unavailable();
        return { binding: account, userId: account.userId, expiresAt: row.expires_at.getTime() };
      });
    },
    startQuorumInvocation(grant) {
      return claimed(grant, async ({ db, key, row }) => {
        if (row.started) throw unavailable();
        await db.query(
          'UPDATE quorum_dispatches SET started=true WHERE execution_id=$1 AND record_key=$2 AND dispatch_key=$3',
          key,
        );
        return true;
      });
    },
    finishQuorumInvocation(grant, result) {
      return claimed(grant, async ({ db, key, row }) => {
        if (!row.started) throw unavailable();
        await db.query(
          'UPDATE quorum_dispatches SET result=$4 WHERE execution_id=$1 AND record_key=$2 AND dispatch_key=$3',
          [...key, boundedResult(result)],
        );
        return true;
      });
    },
    async readQuorumResult(request) {
      requireFields(request, fields);
      return locked(request, ({ row }) => row?.result);
    },
  };
}
