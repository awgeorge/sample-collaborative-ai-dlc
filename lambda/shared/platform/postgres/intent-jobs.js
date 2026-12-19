import { traceFields, timeOnCommit } from '../telemetry.js';
import { pinAnswerFiles } from './intent-gate-files.js';
import { cursorFor, stageFor, sameLane } from './intent-cursor.js';
import { isDeepStrictEqual } from 'node:util';
import { conditionalFailure, requireFields, requireIdentifier } from '../contracts.js';
import { intentSessionLimit, intentWorkspaceMode } from '../intent-session.js';
import { buildApprovalGuidance } from '../../approval-guidance.js';
import { intentKey, intentScope } from '../intent-workflow.js';
import { transaction } from './database.js';

export function dispatchFor(run, stage, cursor = run) {
  return {
    scope: run.scope,
    stage,
    ownership: {
      orchestratorRunId: run.scope.orchestratorRunId,
      stageInstanceId: stage.stageInstanceId,
      stageCallbackId: cursor.callback,
    },
    validationRound: cursor.round,
    ...(cursor.feedback && {
      retry: { reason: 'Section review requested changes', guidance: cursor.feedback },
    }),
    resumeHumanTaskId: cursor.resumeHumanTaskId ?? null,
    idempotencyKey: intentKey(run.scope, cursor.callback),
  };
}

const later = (now, ms) => new Date(Date.parse(now) + ms).toISOString();

// One private record per callback. A lease only grants permission to
// reconcile. It never resets the irreversible queued -> sent transition.
export function createIntentJobs({ pool, clock, ids, put, read, current, load, abort, complete }) {
  function accept(dispatch, profile) {
    const scope = intentScope(dispatch.scope);
    requireIdentifier(profile, 'profile');
    return current(
      scope,
      async ({ db, meta, run, cursor, stage, row }) => {
        if (
          !cursor.callback ||
          row.callbackClosed ||
          !isDeepStrictEqual(dispatch, dispatchFor(run, stage, cursor)) ||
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
        if (cursor.dispatched || ((cursor.index || cursor.resumeHumanTaskId) && !cursor.checkpoint))
          throw conditionalFailure();
        if (
          cursor.resumeHumanTaskId &&
          (!cursor.checkpoint.cliSessionId ||
            cursor.checkpoint.stageInstanceId !== stage.stageInstanceId ||
            cursor.checkpoint.cli !== row.cli ||
            cursor.checkpoint.cliSessionId !== row.cliSessionId)
        )
          throw conditionalFailure();
        const now = clock();
        cursor.dispatched = true;
        await put(db, { ...run, workerProfile: profile });
        await put(
          db,
          {
            executionId,
            sk,
            ...traceFields(),
            scope,
            profile,
            sessionId: ids(),
            objectId: ids(),
            grantId: ids(),
            stageId: stage.stageId,
            ...(stage.unitSlug && {
              unitSlug: stage.unitSlug,
              sectionIndex: stage.sectionIndex,
              laneBase: cursor.base,
            }),
            callback: cursor.callback,
            issuedAt: now,
            deadline: later(now, 3600000),
            answerFiles: await pinAnswerFiles(db, meta, stage, read),
            state: 'queued',
            availableAt: now,
          },
          true,
        );
        return { accepted: true };
      },
      dispatch.ownership.stageCallbackId,
    );
  }

  const readyJobs = `FROM process_records
    WHERE record_key LIKE 'INTENT_JOB#%' AND data->>'state'<>'done'
    AND data->>'profile'=$1 AND data->>'availableAt'<=$2`;

  // Exclude in-flight sessions awaiting the next result poll and jobs that
  // only need cleanup. The age starts at admission, even across retries.
  async function pending(profile) {
    const { rows } = await pool.query(
      `SELECT count(*)::float8 AS depth,
        greatest(0, extract(epoch FROM $2::text::timestamptz - min(data->>'issuedAt')::timestamptz))::float8 AS "oldestSeconds"
        ${readyJobs} AND data->>'state'='queued'`,
      [profile, clock()],
    );
    return rows[0];
  }

  function claim(profile) {
    return transaction(pool, async (db) => {
      const now = clock();
      const job = (
        await db.query(
          `SELECT data ${readyJobs}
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
      const cursor = cursorFor(run, job.callback);
      if (
        meta.orchestratorRunId !== job.scope.orchestratorRunId ||
        cursor?.callback !== job.callback ||
        !['RUNNING', 'WAITING'].includes(meta.status)
      ) {
        timeOnCommit(db, 'worker', 'SUPERSEDED', job.issuedAt, clock());
        return { job: await put(db, { ...job, state: 'stopping' }) };
      }
      const stage = stageFor(run, cursor);
      const row = await read(job.executionId, 'STAGE#' + stage.stageInstanceId, db);
      if (
        row?.stageCallbackId !== job.callback ||
        row.orchestratorRunId !== meta.orchestratorRunId ||
        row.callbackClosed ||
        row.attempt !== (cursor.attempt ?? 0) ||
        row.stageId !== job.stageId ||
        !sameLane(row, job) ||
        !sameLane(row, stageFor(run, cursor))
      )
        throw conditionalFailure();
      if (failed || clock() >= job.deadline) {
        await abort({ db, meta, stage, run, cursor }, 'FAILED');
        timeOnCommit(db, 'worker', 'FAILED', job.issuedAt, clock());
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
      if (job.state === 'queued' && cursor.index > 0) {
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
        hostedGitHub: Boolean(run.github),
        workspaceMode: intentWorkspaceMode(run.plan, stage),
        workspaceRepos: run.plan.github?.map(({ repo, checks }) => ({ url: repo, checks })),
        answerFiles: job.answerFiles?.map(({ ref: _ref, ...descriptor }) => descriptor),
        issueFiles: run.plan.issueFiles?.map(
          ({ attachmentId, filename, mimeType, size, sha256 }) => ({
            attachmentId,
            filename,
            mimeType,
            size,
            sha256,
          }),
        ),
        dispatch: dispatchFor(run, stage, cursor),
        checkpoint: cursor.checkpoint,
        validationGateId: cursor.validationGateId,
      };
    });
  }

  async function seal(db, run, cursor, row, { ticket, checkpoint }) {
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
      job.callback !== cursor.callback ||
      !isDeepStrictEqual(run.scope, job.scope) ||
      run.workerProfile !== job.profile ||
      !checkpoint.ref ||
      (run.copilot &&
        (!job.redeemedAt || (checkpoint.cliSessionId && checkpoint.cli !== 'copilot'))) ||
      !job.reservation ||
      job.reservation.sha256 !== checkpoint.sha256 ||
      job.reservation.bytes !== checkpoint.bytes ||
      row.attempt !== (cursor.attempt ?? 0) ||
      row.stageId !== job.stageId ||
      !sameLane(row, job) ||
      !sameLane(row, stageFor(run, cursor)) ||
      checkpoint.dispatchId !== intentKey(run.scope, cursor.callback) ||
      checkpoint.stageInstanceId !== row.stageInstanceId ||
      checkpoint.cliSessionId !== (row.cliSessionId ?? null) ||
      (checkpoint.cliSessionId && checkpoint.cli !== row.cli) ||
      (cursor.resumeHumanTaskId &&
        (checkpoint.cliSessionId !== cursor.checkpoint.cliSessionId ||
          checkpoint.cli !== cursor.checkpoint.cli)) ||
      (!checkpoint.cliSessionId &&
        (row.state === 'WAITING_FOR_HUMAN' ||
          run.plan.stages[cursor.index].humanValidation === 'required'))
    )
      throw conditionalFailure();
    cursor.checkpoint = checkpoint;
    await put(db, run);
    await put(db, { ...job, checkpoint, state: 'stopping' });
    timeOnCommit(db, 'worker', row.state, job.issuedAt, clock());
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
      pending,
      claim,
      reserve: (ticket, reservation) => prepare(ticket, { reservation }),
      prepare,
      release,
      complete: (ticket, result, checkpoint) =>
        complete(ticket.scope, result, { ticket, checkpoint }),
    }),
  };
}
