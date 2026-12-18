import { traceFields, resumeTrace } from '../telemetry.js';
import { createHash } from 'node:crypto';
import { artifactLogicalKeyFromRow } from '../../artifact-identity.js';
import { isExecutionActive } from '../../artifact-impact.js';
import { mapQuorumEdit } from '../../intent-detail-dto.js';
import { QUORUM_PHASE_HOURS } from '../../quorum-edit-timing.js';
import { sanitizePlan } from '../../quorum-edit.js';
import {
  buildQuorumEditRow,
  executionTypeStateIndex,
  HUMAN_TASK_ANSWER_STATUSES,
  quorumEditKey,
} from '../../v2-process-keys.js';
import { canonicalJson } from '../../workflow-checkpoint.js';
import {
  conditionalFailure,
  PlatformError,
  requireFields,
  requireIdentifier,
} from '../contracts.js';
import { connectedCopilotBinding } from '../copilot-authorization.js';
import { quorumCliModels } from '../../quorum-models.js';
import { isPinnedQuorumModel } from '../quorum-model.js';
import { quorumSignal } from '../quorum-signals.js';
import { readArtifactEntries } from './artifact-rows.js';
import { transaction } from './database.js';
import { admitQuorumEdit } from './quorum-drain.js';
import { createQuorumDispatchActivities } from './quorum-dispatch.js';
import { readQuorumDocuments } from './quorum-documents.js';
import { checkEditWindow, dueQuorumEdits } from './quorum-state.js';

const digest = (value) => createHash('sha256').update(canonicalJson(value)).digest('hex');
const activityFields = ['projectId', 'intentId', 'editId', 'runId'];
const terminal = new Set(['REJECTED', 'FAILED', 'SUCCEEDED', 'CANCELLED']);

// Only phase transitions change updatedAt. Reconstructing from the saved
// timestamp also covers edits started before the timer activity existed.
function deadline(edit) {
  const due = Date.parse(edit.updatedAt) + QUORUM_PHASE_HOURS[edit.state] * 3600_000;
  if (!Number.isFinite(due)) throw conditionalFailure('Invalid Quorum phase or timestamp');
  return due;
}

function requireOpenPhase(edit, now) {
  if (Date.parse(now) >= deadline(edit))
    throw new PlatformError('QUORUM_DEADLINE_PASSED', 'Quorum phase timed out', 409);
}

async function readEdit(db, scope, editId, route) {
  const key = quorumEditKey(scope.intentId, requireIdentifier(editId, 'editId'));
  const edit = (
    await db.query('SELECT data FROM process_records WHERE execution_id=$1 AND record_key=$2', [
      scope.intentId,
      key.sk,
    ])
  ).rows[0]?.data;
  if (!edit || edit.executionId !== scope.intentId || edit.editId !== editId || !edit.workflowRunId)
    throw new PlatformError('QUORUM_EDIT_NOT_FOUND', 'Quorum edit not found', 404);
  if (edit.dispatchRoute !== route) throw conditionalFailure('Quorum dispatch profile changed');
  return edit;
}

// Capture only a digest of the public account binding. A new token for the
// same account and generation is valid. Reconnecting after revocation is not.
async function captureDispatch(db, profile, meta, userId, now) {
  if (!profile) return { fields: {} };
  const model = quorumCliModels(meta)?.copilot;
  if (meta.agentCli !== 'copilot' || !isPinnedQuorumModel(model))
    throw new PlatformError(
      'QUORUM_MODEL_REQUIRED',
      'Select a pinned Copilot model for Quorum',
      409,
    );
  const { rows } = await db.query(
    "SELECT data - 'secretReference' AS data FROM copilot_user_connections WHERE user_id=$1 FOR SHARE",
    [userId],
  );
  const account = connectedCopilotBinding(rows[0]?.data, Date.parse(now));
  if (
    account.oauthClientId !== profile.oauthClientId ||
    account.userId !== userId ||
    !account.connectionId ||
    !account.githubUserId ||
    !Number.isSafeInteger(account.revision)
  )
    throw new PlatformError('COPILOT_RECONNECT_REQUIRED', 'Reconnect your Copilot account', 403);
  return {
    account,
    fields: {
      dispatchRoute: profile.route,
      dispatchModel: model,
      dispatchBinding: digest(account),
    },
  };
}

async function transition(db, edit, state, fields, now) {
  const next = {
    ...edit,
    ...fields,
    state,
    updatedAt: now,
    ...(terminal.has(state) ? { completedAt: now } : {}),
    ...executionTypeStateIndex({
      executionId: edit.executionId,
      type: 'QEDIT',
      state,
      id: edit.editId,
    }),
  };
  const result = await db.query(
    "UPDATE process_records SET data=$3 WHERE execution_id=$1 AND record_key=$2 AND data->>'state'=$4",
    [edit.executionId, edit.sk, next, edit.state],
  );
  if (!result.rowCount) throw conditionalFailure('Quorum edit changed');
  if (edit.dispatchRoute)
    await db.query('DELETE FROM quorum_dispatches WHERE execution_id=$1 AND record_key=$2', [
      edit.executionId,
      edit.sk,
    ]);
  return mapQuorumEdit(next);
}

// The edit has a dedicated workflow, including on a completed intent. Only
// identifiers cross the outbox. The listener reads the committed plan/decision.
async function notifyWorkflow(db, { projectId, intentId }, { editId, workflowRunId }, action) {
  const { id, executionId, runId, name, payload } = quorumSignal(
    { projectId, intentId, editId, runId: workflowRunId },
    action,
  );
  await db.query(
    'INSERT INTO workflow_outbox(id,execution_id,run_id,signal_name,payload) VALUES($1,$2,$3,$4,$5)',
    [id, executionId, runId, name, payload],
  );
}

export function createQuorumEdits({
  pool,
  quorum,
  binding,
  clock,
  ids,
  lockScope,
  lockEditor,
  authorizeHeads,
  currentHead,
  downstream,
  changed,
  appendProcess,
  applyDocuments,
}) {
  const snapshot = async (db, scope, artifactId) => {
    const all = await readArtifactEntries(db, scope);
    const head = currentHead(all, scope, artifactId);
    const reference = artifactLogicalKeyFromRow(head.view);
    const closure = await downstream(db, scope, reference);
    const targets = new Map([
      [reference, head],
      ...closure.map((item) => [item.id, currentHead(all, scope, item.id)]),
    ]);
    // Include generation, revision, content hash, relationship and verification
    // metadata. Even a same-content replacement invalidates a pending plan.
    return {
      head,
      reference,
      closure,
      targets,
      hash: digest({ closure, rows: [...targets.values()] }),
    };
  };
  const reviewed = async (db, scope, meta, edit) => {
    if (
      isExecutionActive(meta) ||
      (meta.orchestratorRunId ?? null) !== edit.intentRunId ||
      meta.status !== edit.intentStatus
    )
      throw conditionalFailure('Intent changed since the edit was requested');
    const state = await snapshot(db, scope, edit.artifactId);
    if (state.hash !== edit.snapshotHash) throw conditionalFailure('Quorum documents changed');
    return state;
  };
  const activity = (input, extra, run) => {
    requireFields(input, [...activityFields, ...extra]);
    requireIdentifier(input.runId, 'runId');
    return transaction(pool, async (db) => {
      const meta = await lockScope(db, input);
      if (!meta || meta.intentId !== input.intentId) throw conditionalFailure();
      const edit = await readEdit(db, input, input.editId, quorum?.route);
      if (edit.workflowRunId !== input.runId) throw conditionalFailure('Quorum workflow changed');
      resumeTrace(edit);
      return run(db, meta, edit);
    });
  };
  const close = async (db, scope, edit, now, failureReason) => {
    const cancelled = edit.state === 'AWAITING_APPROVAL';
    const result = await transition(
      db,
      edit,
      cancelled ? 'CANCELLED' : 'FAILED',
      { closedFrom: edit.state, failureReason },
      now,
    );
    await changed(
      db,
      scope,
      { userId: 'quorum' },
      cancelled ? 'v2.quorum_edit.cancelled' : 'v2.quorum_edit.failed',
      cancelled ? 'Quorum review timed out' : 'Quorum edit failed',
      now,
    );
    return result;
  };
  // A timer is just a wake-up. Derive the current phase under lock, so
  // neither an early timer nor an old phase can cancel a fresh review.
  const checkQuorumDeadline = (input) =>
    activity(input, [], async (db, _meta, edit) => {
      const { state } = edit;
      if (terminal.has(state)) return { state, deadlineAt: null, expired: false };
      const due = deadline(edit);
      const now = clock();
      if (Date.parse(now) < due)
        return { state, deadlineAt: new Date(due).toISOString(), expired: false };
      const reason = {
        PLANNING: 'plan_timeout',
        AWAITING_APPROVAL: 'decision_timeout',
        APPLYING: 'apply_timeout',
      }[state];
      const result = await close(db, input, edit, now, reason);
      return { state: result.state, deadlineAt: null, expired: true };
    });
  // Discover the actor before taking locks in membership -> execution order.
  // Re-read the decision and all document versions under those locks.
  const withEditor = (input, phase, run, replay) =>
    transaction(pool, async (db) => {
      const hint = await readEdit(db, input, input.editId, quorum?.route);
      if (hint.workflowRunId !== input.runId) throw conditionalFailure('Quorum workflow changed');
      const actorField = phase === 'PLANNING' ? 'requestedBy' : 'decidedBy';
      if (hint.state !== phase && !replay) {
        const meta = await lockScope(db, input);
        if (meta?.intentId !== input.intentId) throw conditionalFailure();
        return null;
      }
      const userId = hint[actorField];
      if (!userId) throw conditionalFailure();
      const editor = await lockEditor(db, input, { userId });
      const edit = await readEdit(db, input, input.editId, quorum?.route);
      if (
        edit.workflowRunId !== input.runId ||
        edit[actorField] !== userId ||
        editor.meta.intentId !== input.intentId
      )
        throw conditionalFailure();
      resumeTrace(edit);
      if (edit.state !== phase) return replay ? replay(edit) : null;
      requireOpenPhase(edit, clock());
      const state = await reviewed(db, input, editor.meta, edit);
      await authorizeHeads(
        db,
        editor,
        [edit.artifactId, ...(edit.approvedArtifactIds ?? [])].map((id) => state.targets.get(id)),
      );
      const { fields: dispatch, account } = await captureDispatch(
        db,
        quorum,
        editor.meta,
        userId,
        clock(),
      );
      if (
        dispatch.dispatchBinding !== edit.dispatchBinding ||
        dispatch.dispatchModel !== edit.dispatchModel
      )
        throw conditionalFailure('Quorum authorization changed');
      return run(db, edit, state, editor.meta, account);
    });
  return {
    async requestQuorumEdit(scope, { actor, artifactId, changeDescription }) {
      if (
        typeof changeDescription !== 'string' ||
        !changeDescription.trim() ||
        Buffer.byteLength(changeDescription) > 32768
      )
        throw new PlatformError(
          'INVALID_CHANGE',
          'Describe the requested change in at most 32 KiB',
        );
      return transaction(pool, async (db) => {
        const editor = await lockEditor(db, scope, actor);
        await admitQuorumEdit(db);
        const { meta } = editor;
        await checkEditWindow(db, meta, { editing: true });
        if (meta.intentId !== scope.intentId) throw conditionalFailure();
        // An answered wait can still be parked while its signal is in flight.
        // Starting an edit here would block consumption of that saved answer.
        if (meta.status === 'WAITING') {
          const pending = await db.query(
            `SELECT 1 FROM process_records WHERE execution_id=$1 AND record_key LIKE 'HUMAN#%'
               AND data->>'status'=ANY($2::text[]) AND data->>'callbackConsumedAt' IS NULL
               AND (data->>'humanTaskId'=$3 OR
                    (data->>'orchestratorRunId'=$4 AND data->>'laneGate'='true'))
             LIMIT 1`,
            [
              scope.intentId,
              HUMAN_TASK_ANSWER_STATUSES,
              meta.pendingHumanTaskId,
              meta.orchestratorRunId,
            ],
          );
          if (pending.rowCount)
            throw new PlatformError(
              'gate_resume_pending',
              'A gate answer is waiting to resume',
              409,
            );
        }
        const { head, reference, hash } = await snapshot(db, scope, artifactId);
        await authorizeHeads(db, editor, [head]);
        const now = clock();
        const edit = {
          ...buildQuorumEditRow({
            executionId: scope.intentId,
            editId: 'qe-' + ids(),
            artifactId: reference,
            artifactType: head.data.artifactType,
            artifactTitle: head.data.title,
            changeDescription: changeDescription.trim(),
            requestedBy: actor.userId,
            requestedByName: actor.displayName,
            now,
          }),
          ...(await captureDispatch(db, quorum, meta, actor.userId, now)).fields,
          ...traceFields(),
          workflowRunId: ids(),
          intentRunId: meta.orchestratorRunId ?? null,
          intentStatus: meta.status,
          snapshotHash: hash,
        };
        await appendProcess(db, edit);
        await changed(
          db,
          scope,
          actor,
          'v2.quorum_edit.requested',
          `Quorum edit requested for "${edit.artifactTitle || reference}"`,
          now,
        );
        await notifyWorkflow(db, scope, edit, 'requested');
        return mapQuorumEdit(edit);
      });
    },
    async decideQuorumEdit(scope, { actor, editId, decision, approvedArtifactIds }) {
      if (
        !['approve', 'reject'].includes(decision) ||
        (approvedArtifactIds !== undefined && !Array.isArray(approvedArtifactIds))
      )
        throw new PlatformError(
          'INVALID_DECISION',
          'Expected approve or reject and an optional list of artifact IDs',
        );
      return transaction(pool, async (db) => {
        const editor = await lockEditor(db, scope, actor);
        const edit = await readEdit(db, scope, editId, quorum?.route);
        resumeTrace(edit);
        if (edit.state !== 'AWAITING_APPROVAL')
          throw conditionalFailure('Quorum is not awaiting approval');
        requireOpenPhase(edit, clock());
        const approve = decision === 'approve';
        const selected = new Set(
          approvedArtifactIds ?? edit.plan.items.map((item) => item.artifactId),
        );
        const approved = approve
          ? edit.plan.items.map((item) => item.artifactId).filter((id) => selected.has(id))
          : [];
        // Rejecting is still possible after a document changes.
        if (approve) {
          const { targets } = await reviewed(db, scope, editor.meta, edit);
          await authorizeHeads(
            db,
            editor,
            [edit.artifactId, ...approved].map((id) => targets.get(id)),
          );
        } else {
          const head = currentHead(await readArtifactEntries(db, scope), scope, edit.artifactId);
          await authorizeHeads(db, editor, [head]);
        }
        const now = clock();
        const dispatch = approve
          ? (await captureDispatch(db, quorum, editor.meta, actor.userId, now)).fields
          : {};
        if (
          approve &&
          (dispatch.dispatchModel !== edit.dispatchModel ||
            (actor.userId === edit.requestedBy &&
              dispatch.dispatchBinding !== edit.dispatchBinding))
        )
          throw conditionalFailure('Quorum authorization changed');
        const result = await transition(
          db,
          edit,
          approve ? 'APPLYING' : 'REJECTED',
          {
            ...dispatch,
            approvedArtifactIds: approved,
            decidedBy: actor.userId,
            decidedByName: actor.displayName ?? null,
            decidedAt: now,
          },
          now,
        );
        await changed(
          db,
          scope,
          actor,
          'v2.quorum_edit.decided',
          approve
            ? `Quorum plan approved for ${approved.length} downstream document(s)`
            : 'Quorum plan rejected',
          now,
        );
        await notifyWorkflow(db, scope, edit, 'decided');
        return result;
      });
    },
    quorumActivities: {
      ...(quorum ? createQuorumDispatchActivities({ withEditor, clock, deadline }) : {}),
      checkQuorumDeadline,
      async expireDueQuorumEdits(options) {
        const due = await dueQuorumEdits(pool, binding, clock(), options, quorum?.route);
        let expired = 0;
        for (const scope of due) if ((await checkQuorumDeadline(scope)).expired) expired += 1;
        return { checked: due.length, expired };
      },
      readQuorumEdit: (input) =>
        activity(input, [], async (_db, _meta, edit) => mapQuorumEdit(edit)),
      async readQuorumWork(input) {
        requireFields(input, [...activityFields, 'phase']);
        requireIdentifier(input.runId, 'runId');
        if (!['PLANNING', 'APPLYING'].includes(input.phase)) throw conditionalFailure();
        return withEditor(input, input.phase, async (db, edit, state, meta) => ({
          ...(await readQuorumDocuments(db, input, edit, state)),
          changeDescription: edit.changeDescription,
          requestedCli: meta.agentCli ?? null,
          cliModels: meta.cliModels ?? null,
          tierModels: meta.tierModels ?? null,
        }));
      },
      async recordQuorumPlan(input) {
        requireFields(input, [...activityFields, 'plan']);
        requireIdentifier(input.runId, 'runId');
        if (!Array.isArray(input.plan?.items))
          throw new PlatformError('INVALID_PLAN', 'Expected plan items');
        const planHash = digest(input.plan);
        return withEditor(
          input,
          'PLANNING',
          async (db, edit, { closure }) => {
            const plan = sanitizePlan({ parsed: input.plan, downstream: closure });
            const now = clock();
            const result = await transition(db, edit, 'AWAITING_APPROVAL', { plan, planHash }, now);
            await changed(
              db,
              input,
              { userId: 'quorum' },
              'v2.quorum_edit.plan_ready',
              `Quorum proposed a plan for ${plan.items.length} downstream document(s)`,
              now,
            );
            return result;
          },
          (edit) => {
            if (edit.planHash === planHash) return mapQuorumEdit(edit);
            throw conditionalFailure('Quorum planning is closed');
          },
        );
      },
      async applyQuorumEdit(input) {
        requireFields(input, [...activityFields, 'rewrites']);
        requireIdentifier(input.runId, 'runId');
        if (!Array.isArray(input.rewrites))
          throw new PlatformError('INVALID_REWRITES', 'Expected Quorum rewrites');
        const applyHash = digest(input.rewrites);
        return withEditor(
          input,
          'APPLYING',
          async (db, edit, { targets }) => {
            const now = clock();
            const outcome = await applyDocuments(db, input, edit, targets, now);
            const result = await transition(db, edit, 'SUCCEEDED', { ...outcome, applyHash }, now);
            await changed(
              db,
              input,
              { userId: 'quorum' },
              'v2.quorum_edit.succeeded',
              `Quorum updated the source and ${outcome.updatedArtifactIds.length} downstream document(s). ${outcome.failedArtifactIds.length} approved rewrite(s) failed.`,
              now,
            );
            return result;
          },
          (edit) => {
            if (edit.state === 'SUCCEEDED' && edit.applyHash === applyHash)
              return mapQuorumEdit(edit);
            throw conditionalFailure('Expected an approved Quorum plan');
          },
        );
      },
      closeQuorumEdit: (input) =>
        activity(input, ['fromState'], async (db, _meta, edit) => {
          const from = input.fromState;
          if (!['PLANNING', 'AWAITING_APPROVAL', 'APPLYING'].includes(from))
            throw conditionalFailure();
          if (edit.closedFrom === from) return mapQuorumEdit(edit);
          if (edit.state !== from) throw conditionalFailure('Quorum phase changed');
          const now = clock();
          if (from === 'AWAITING_APPROVAL' && Date.parse(now) < deadline(edit))
            throw conditionalFailure('Quorum review is still open');
          const reason = {
            PLANNING: 'plan_failed',
            AWAITING_APPROVAL: 'decision_timeout',
            APPLYING: 'apply_failed',
          }[from];
          return close(db, input, edit, now, reason);
        }),
    },
  };
}
