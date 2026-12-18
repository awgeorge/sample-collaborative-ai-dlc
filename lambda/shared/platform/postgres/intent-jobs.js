import { isDeepStrictEqual } from 'node:util';
import { conditionalFailure, requireFields, requireIdentifier } from '../contracts.js';
import { intentSessionLimit } from '../intent-session.js';
import { buildApprovalGuidance } from '../../approval-guidance.js';
import { intentKey, intentScope } from '../intent-workflow.js';
import { transaction } from './database.js';

export function dispatchFor(run, stage) {
  return {
    scope: run.scope,
    stage,
    ownership: {
      orchestratorRunId: run.scope.orchestratorRunId,
      stageInstanceId: stage.stageInstanceId,
      stageCallbackId: run.callback,
    },
    validationRound: run.round,
    resumeHumanTaskId: run.resumeHumanTaskId ?? null,
    idempotencyKey: intentKey(run.scope, run.callback),
  };
}

const later = (now, ms) => new Date(Date.parse(now) + ms).toISOString();

// One private record per callback. A lease only grants permission to
// reconcile. It never resets the irreversible queued -> sent transition.
export function createIntentJobs({ pool, clock, ids, put, read, current, load, abort, complete }) {
  function accept(dispatch, profile) {
    const scope = intentScope(dispatch.scope);
    requireIdentifier(profile, 'profile');
    return current(scope, async ({ db, run, stage, row }) => {
      if (
        !run.callback ||
        row.callbackClosed ||
        !isDeepStrictEqual(dispatch, dispatchFor(run, stage)) ||
        (run.workerProfile && run.workerProfile !== profile)
      )
        throw conditionalFailure();
      const executionId = scope.intentId;
      const sk = 'INTENT_JOB#' + dispatch.idempotencyKey;
      const existing = await read(executionId, sk, db);
      if (existing) {
        if (existing.profile !== profile) throw conditionalFailure();
        return { accepted: true };
      }
      if (run.dispatched || ((run.index || run.resumeHumanTaskId) && !run.checkpoint))
        throw conditionalFailure();
      if (
        run.resumeHumanTaskId &&
        (!run.checkpoint.cliSessionId ||
          run.checkpoint.stageInstanceId !== stage.stageInstanceId ||
          run.checkpoint.cli !== row.cli ||
          run.checkpoint.cliSessionId !== row.cliSessionId)
      )
        throw conditionalFailure();
      const now = clock();
      await put(db, { ...run, workerProfile: profile, dispatched: true });
      await put(
        db,
        {
          executionId,
          sk,
          scope,
          profile,
          sessionId: ids(),
          objectId: ids(),
          grantId: ids(),
          stageId: stage.stageId,
          callback: run.callback,
          issuedAt: now,
          deadline: later(now, 3600000),
          state: 'queued',
          availableAt: now,
        },
        true,
      );
      return { accepted: true };
    });
  }

  function claim(profile) {
    return transaction(pool, async (db) => {
      const now = clock();
      const job = (
        await db.query(
          `SELECT data FROM process_records
        WHERE record_key LIKE 'INTENT_JOB#%' AND data->>'state'<>'done'
        AND data->>'profile'=$1 AND data->>'availableAt'<=$2
        ORDER BY data->>'availableAt',record_key LIMIT 1 FOR UPDATE SKIP LOCKED`,
          [profile, now],
        )
      ).rows[0]?.data;
      if (!job) return null;
      return put(db, { ...job, lease: ids(), availableAt: later(now, 90000) });
    });
  }

  async function locked(db, ticket) {
    const job = (
      await db.query(
        'SELECT data FROM process_records WHERE execution_id=$1 AND record_key=$2 FOR UPDATE',
        [ticket.executionId, ticket.sk],
      )
    ).rows[0]?.data;
    if (
      !job?.lease ||
      job.lease !== ticket.lease ||
      job.availableAt <= clock() ||
      job.profile !== ticket.profile ||
      !isDeepStrictEqual(job.scope, ticket.scope)
    )
      throw conditionalFailure();
    return job;
  }

  // Lock execution before job throughout. Never hold either during I/O.
  function prepare(ticket, { probe, challenge, claimHash, reservation, failed = false } = {}) {
    return transaction(pool, async (db) => {
      const { meta, run } = await load(db, ticket.scope);
      const job = await locked(db, ticket);
      if (job.state === 'stopping') return { job };
      if (!run || run.workerProfile !== job.profile) throw conditionalFailure();
      if (
        meta.orchestratorRunId !== job.scope.orchestratorRunId ||
        run.callback !== job.callback ||
        !['RUNNING', 'WAITING'].includes(meta.status)
      ) {
        return { job: await put(db, { ...job, state: 'stopping' }) };
      }
      const stage = run.plan.stages[run.index];
      const row = await read(job.executionId, 'STAGE#' + stage.stageInstanceId, db);
      if (
        row?.stageCallbackId !== job.callback ||
        row.orchestratorRunId !== meta.orchestratorRunId ||
        row.callbackClosed ||
        row.attempt !== (run.attempt ?? 0) ||
        row.stageId !== job.stageId ||
        row.unitSlug != null
      )
        throw conditionalFailure();
      if (failed || clock() >= job.deadline) {
        await abort({ db, meta, stage, run }, 'FAILED');
        return { job: await put(db, { ...job, state: 'stopping' }) };
      }
      if (probe) {
        if (job.state !== 'queued') throw conditionalFailure();
        return { job: await put(db, { ...job, probed: true }) };
      }
      // Record the result digest before starting an immutable upload.
      // A later controller can recover a lost reply from Blob alone.
      if (reservation) {
        requireFields(reservation, ['sha256', 'bytes']);
        if (
          job.state !== 'sent' ||
          job.deadline <= clock() ||
          !/^[0-9a-f]{64}$/.test(reservation.sha256) ||
          !Number.isSafeInteger(reservation.bytes) ||
          reservation.bytes < 1 ||
          reservation.bytes > intentSessionLimit ||
          (job.reservation && !isDeepStrictEqual(job.reservation, reservation))
        )
          throw conditionalFailure();
        return { job: await put(db, { ...job, reservation }) };
      }
      if (challenge !== undefined) {
        if (job.state !== 'queued' || !/^[a-f0-9]{64}$/.test(challenge)) throw conditionalFailure();
        if (run.copilot ? !/^[a-f0-9]{64}$/.test(claimHash) : claimHash !== undefined)
          throw conditionalFailure();
        return { job: await put(db, { ...job, state: 'sent', challenge, claimHash }) };
      }
      let approvalGuidance;
      if (job.state === 'queued' && run.index > 0) {
        const records = (
          await db.query(
            "SELECT data FROM process_records WHERE execution_id=$1 AND (record_key LIKE 'STAGE#%' OR record_key LIKE 'HUMAN#%') ORDER BY record_key",
            [job.executionId],
          )
        ).rows.map((r) => r.data);
        approvalGuidance = buildApprovalGuidance(
          {
            stages: records.filter((r) => r.sk.startsWith('STAGE#')),
            humanTasks: records.filter((r) => r.sk.startsWith('HUMAN#')),
          },
          { stageInstanceId: stage.stageInstanceId },
        );
      }
      return {
        job,
        approvalGuidance,
        meta,
        dispatch: dispatchFor(run, stage),
        checkpoint: run.checkpoint,
        validationGateId: run.validationGateId,
      };
    });
  }

  async function seal(db, run, row, { ticket, checkpoint }) {
    const job = await locked(db, ticket);
    requireFields(checkpoint, [
      'ref',
      'sha256',
      'bytes',
      'dispatchId',
      'stageInstanceId',
      'cli',
      'cliSessionId',
    ]);
    if (
      job.state !== 'sent' ||
      job.deadline <= clock() ||
      job.callback !== run.callback ||
      !isDeepStrictEqual(run.scope, job.scope) ||
      run.workerProfile !== job.profile ||
      !checkpoint.ref ||
      (run.copilot &&
        (!job.redeemedAt || (checkpoint.cliSessionId && checkpoint.cli !== 'copilot'))) ||
      !job.reservation ||
      job.reservation.sha256 !== checkpoint.sha256 ||
      job.reservation.bytes !== checkpoint.bytes ||
      row.attempt !== (run.attempt ?? 0) ||
      row.stageId !== job.stageId ||
      row.unitSlug != null ||
      checkpoint.dispatchId !== intentKey(run.scope, run.callback) ||
      checkpoint.stageInstanceId !== row.stageInstanceId ||
      checkpoint.cliSessionId !== (row.cliSessionId ?? null) ||
      (checkpoint.cliSessionId && checkpoint.cli !== row.cli) ||
      (run.resumeHumanTaskId &&
        (checkpoint.cliSessionId !== run.checkpoint.cliSessionId ||
          checkpoint.cli !== run.checkpoint.cli)) ||
      (!checkpoint.cliSessionId &&
        (row.state === 'WAITING_FOR_HUMAN' ||
          run.plan.stages[run.index].humanValidation === 'required'))
    )
      throw conditionalFailure();
    await put(db, { ...run, checkpoint });
    await put(db, { ...job, checkpoint, state: 'stopping' });
  }

  function release(ticket, stopped = false) {
    return transaction(pool, async (db) => {
      const job = await locked(db, ticket);
      if (stopped && job.state !== 'stopping') throw conditionalFailure();
      await put(db, {
        ...job,
        lease: null,
        state: stopped ? 'done' : job.state,
        availableAt: later(clock(), 10000),
      });
    });
  }

  return {
    seal,
    workers: Object.freeze({
      accept,
      claim,
      reserve: (ticket, reservation) => prepare(ticket, { reservation }),
      prepare,
      release,
      complete: (ticket, result, checkpoint) =>
        complete(ticket.scope, result, { ticket, checkpoint }),
    }),
  };
}
