import { isDeepStrictEqual } from 'node:util';
import {
  MAX_ATTACHMENTS,
  supportsGateAttachments,
  currentAnswerAttachments,
} from '../../intent-attachment-keys.js';
import { conditionalFailure, PlatformError } from '../contracts.js';

// Called after the answer's identity, stage ownership and decision checks.
// File promotion, discarding unselected uploads, the immutable answer and
// its outbox signal all commit in the same execution transaction.
export async function commitGateFiles(db, put, meta, gate, stage, ids = [], now) {
  if (
    !Array.isArray(ids) ||
    ids.length > MAX_ATTACHMENTS ||
    new Set(ids).size !== ids.length ||
    ids.some((id) => typeof id !== 'string')
  )
    throw new PlatformError('INVALID_ATTACHMENT_IDS', 'Invalid attachment selection');
  if (!supportsGateAttachments(meta)) {
    if (ids.length) throw conditionalFailure('This run does not support files on answers');
    return null;
  }
  const { rows } = await db.query(
    `SELECT data FROM process_records WHERE execution_id=$1 AND record_key LIKE 'ISSUE-FILE#%'
   AND data->>'gateRunId'=$2 AND data->'file'->>'humanTaskId'=$3 AND data->>'cleanupAfter'>$4
   AND NOT (data ? 'retiring') FOR UPDATE`,
    [meta.intentId, meta.orchestratorRunId, gate.humanTaskId, now],
  );
  const byId = new Map(rows.map(({ data }) => [data.file.attachmentId, data]));
  const files = ids.map((id) => {
    const record = byId.get(id);
    if (
      !record?.ref ||
      record.upload ||
      record.projectId !== meta.projectId ||
      record.file.stageAttempt !== (stage ? (stage.attempt ?? 0) : undefined)
    )
      throw conditionalFailure('A selected file is unavailable for this answer');
    return record.file;
  });
  if (!rows.length) return null;
  for (const { data } of rows) {
    if (ids.includes(data.file.attachmentId)) {
      const { cleanupAfter: _expires, ...sealed } = data;
      await put(db, sealed);
    } else await put(db, { ...data, cleanupAfter: now });
  }
  return files;
}

// Filter only the active view. Saved answers and their original bytes remain
// available for history even after a new run or section attempt takes over.
async function activeAnswers(db, meta) {
  const { rows } = await db.query(
    `SELECT data FROM process_records WHERE execution_id=$1 AND
   (record_key LIKE 'STAGE#%' OR record_key LIKE 'HUMAN#%')`,
    [meta.intentId],
  );
  const records = rows.map((r) => r.data);
  const stages = records.filter((row) => row.sk.startsWith('STAGE#'));
  const humanTasks = records.filter((row) => row.sk.startsWith('HUMAN#'));
  return { files: currentAnswerAttachments(meta, { stages, humanTasks }), humanTasks };
}

export async function refreshAnswerFiles(db, meta) {
  if (!meta.answerAttachments?.length) return false;
  const { files } = await activeAnswers(db, meta);
  if (files.length === meta.answerAttachments.length) return false;
  meta.answerAttachments = files;
  meta.attachmentRevision = (meta.attachmentRevision ?? 0) + 1;
  return true;
}

// Freeze answer inputs when the controller accepts the callback. A sibling
// lane can answer later without changing what an already leased job can read.
export async function pinAnswerFiles(db, meta, stage, read) {
  if (!meta.answerAttachments?.length) return;
  if (!supportsGateAttachments(meta)) throw conditionalFailure();
  const { files, humanTasks } = await activeAnswers(db, meta);
  const pins = [];
  for (const file of files) {
    const gate = humanTasks.find((task) => task.humanTaskId === file.humanTaskId);
    if (!gate?.attachments?.some((f) => isDeepStrictEqual(f, file))) throw conditionalFailure();
    if (
      stage.unitSlug &&
      gate.stageInstanceId &&
      gate.unitSlug &&
      gate.sectionIndex === stage.sectionIndex &&
      gate.unitSlug !== stage.unitSlug
    )
      continue;
    const record = await read(meta.intentId, 'ISSUE-FILE#' + file.attachmentId, db);
    if (
      !record?.ref ||
      record.cleanupAfter ||
      record.projectId !== meta.projectId ||
      record.gateRunId !== gate.orchestratorRunId ||
      !isDeepStrictEqual(record.file, file)
    )
      throw conditionalFailure('Answer attachment unavailable');
    const { attachmentId, filename, mimeType, size, humanTaskId, questionIndex } = file;
    pins.push({
      attachmentId,
      filename,
      mimeType,
      size,
      humanTaskId,
      questionIndex,
      sha256: record.sha256,
      ref: record.ref,
    });
  }
  return pins.length ? pins : undefined;
}
