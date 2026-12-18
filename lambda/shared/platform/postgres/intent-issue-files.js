import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { MAX_ATTACHMENTS, MAX_ATTACHMENT_TOTAL_BYTES } from '../../intent-attachment-keys.js';
import { conditionalFailure, PlatformError } from '../contracts.js';
import { transaction } from './database.js';
import { requireSpaceAccess } from './access.js';

const key = (id) => 'ISSUE-FILE#' + id;
const list = (meta) => ({
  attachments: meta.attachments ?? [],
  attachmentRevision: meta.attachmentRevision ?? 0,
});
const missing = () => new PlatformError('ATTACHMENT_NOT_FOUND', 'Attachment not found', 404);
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');

const imported = (attachment) => ({ status: 'imported', attachment });

// Only public descriptors live on META. A private reservation precedes
// every Blob write so a crash, lost acknowledgement or rejected commit
// leaves a recoverable cleanup target, never a dangling public file.
export function createIssueFiles({
  pool,
  blobs,
  issues,
  source,
  lock,
  read,
  put,
  saveMeta,
  clock,
  ids,
}) {
  async function access(db, { projectId, intentId, userId }, write = false) {
    await requireSpaceAccess(db, projectId, userId, write ? 'write' : 'read');
    const meta = await lock(db, intentId);
    if (meta.projectId !== projectId || meta.intentId !== intentId) throw missing();
    if (write && meta.status !== 'DRAFT') throw conditionalFailure('Only drafts can change files');
    return meta;
  }
  async function change(db, meta, attachments) {
    meta.attachments = attachments;
    meta.attachmentRevision = (meta.attachmentRevision ?? 0) + 1;
    await saveMeta(db, meta);
    return list(meta);
  }
  async function committed(db, meta, attachmentId) {
    const file = meta.attachments?.find((f) => f.attachmentId === attachmentId);
    if (!file) throw missing();
    const record = await read(meta.intentId, key(attachmentId), db);
    if (
      !record?.ref ||
      record.cleanupAfter ||
      record.projectId !== meta.projectId ||
      !isDeepStrictEqual(record.file, file)
    )
      throw missing();
    return record;
  }
  async function capture(db, meta, plan) {
    if (!meta.attachments?.length) return;
    plan.issueFiles = [];
    for (const { attachmentId } of meta.attachments) {
      const { ref, sha256, file } = await committed(db, meta, attachmentId);
      const { size, filename, mimeType } = file;
      plan.issueFiles.push({ attachmentId, filename, mimeType, size, sha256, ref });
    }
  }
  async function importFiles(scope, id) {
    if (!issues)
      throw new PlatformError('TRACKER_SOURCE_UNAVAILABLE', 'GitHub Issues is not enabled', 501);
    const inspect = async (db) => {
      const meta = await access(db, scope, true);
      const { project, pin } = await source(db, meta);
      const matches = (value) =>
        meta.attachments?.find(
          (file) =>
            file.source?.attachmentId === value &&
            file.source.bindingId === meta.source.bindingId &&
            file.source.resourceId === meta.source.resourceId,
        );
      return { meta, project, pin, matches };
    };
    const before = await transaction(pool, inspect);
    const existing = id && before.matches(id);
    if (existing) return imported(existing);
    const result = await issues.attachments(before.project, before.pin, id);
    const current = async (db) => {
      const state = await inspect(db);
      if (
        !isDeepStrictEqual(state.pin, before.pin) ||
        !isDeepStrictEqual(state.project, before.project)
      )
        throw conditionalFailure('The source issue changed during import');
      return state;
    };
    if (!id)
      return transaction(pool, async (db) => {
        const { matches } = await current(db);
        return { attachments: result.attachments.filter((file) => !matches(file.id)) };
      });
    if (result.status !== 'downloaded') return result;
    const { projectId, intentId, userId } = scope;
    const { filename, mimeType, size } = result.descriptor;
    const attachmentId = ids();
    const file = {
      attachmentId,
      filename,
      mimeType,
      size,
      uploadedBy: userId,
      uploadedAt: clock(),
      source: { ...before.meta.source, ...result.source },
    };
    const pending = {
      executionId: intentId,
      sk: key(attachmentId),
      projectId,
      file,
      sha256: hash(result.bytes),
      cleanupAfter: new Date(Date.parse(clock()) + 300000).toISOString(),
    };
    const reserveOrCommit = async (db, stored) => {
      const { meta, matches } = await current(db);
      const other = matches(id);
      if (other) return imported(other);
      if (meta.attachmentRevision !== before.meta.attachmentRevision)
        throw conditionalFailure('Attachments changed during import. Retry from the draft.');
      const files = list(meta).attachments;
      if (
        files.length >= MAX_ATTACHMENTS ||
        files.reduce((sum, f) => sum + f.size, size) > MAX_ATTACHMENT_TOTAL_BYTES
      )
        return {
          status: 'skipped',
          reason: 'An intent can have up to 50 attachments and 25 MB in total.',
        };
      if (!stored) {
        await put(db, pending, true);
        return;
      }
      // Cleanup claims expired reservations before retiring their bytes.
      const updated = await db.query(
        "UPDATE process_records SET data=(data-'cleanupAfter') || $3::jsonb WHERE execution_id=$1 AND record_key=$2 AND NOT (data ? 'retiring') AND data->>'cleanupAfter'>$4 AND data->>'sha256'=$5",
        [intentId, pending.sk, { ref: stored.ref }, clock(), pending.sha256],
      );
      if (!updated.rowCount) throw conditionalFailure();
      await change(db, meta, [...files, file]);
      return imported(file);
    };
    const resolved = await transaction(pool, (db) => reserveOrCommit(db));
    if (resolved) return resolved;
    const stored = await blobs.put(scope, result.bytes, { objectId: attachmentId });
    if (!stored.ref || stored.sha256 !== pending.sha256 || stored.bytes !== size)
      throw conditionalFailure();
    return transaction(pool, (db) => reserveOrCommit(db, stored));
  }

  async function download(scope, id) {
    const lookup = () =>
      transaction(pool, async (db) => committed(db, await access(db, scope), id));
    const { ref, sha256, file } = await lookup();
    const bytes = await blobs.get(scope, ref, { maxBytes: file.size });
    if (bytes.length !== file.size || hash(bytes) !== sha256 || (await lookup()).ref !== ref)
      throw missing();
    return { filename: file.filename, mimeType: file.mimeType, bytes };
  }
  async function remove(scope, id, revision) {
    return transaction(pool, async (db) => {
      const meta = await access(db, scope, true);
      if (revision !== meta.attachmentRevision)
        throw conditionalFailure('Attachments changed. Refresh before removing.');
      const record = await committed(db, meta, id);
      await put(db, { ...record, cleanupAfter: clock() });
      return change(
        db,
        meta,
        meta.attachments.filter((f) => f.attachmentId !== id),
      );
    });
  }
  async function cleanup() {
    const { rows } = await pool.query(
      "SELECT data FROM process_records WHERE record_key LIKE 'ISSUE-FILE#%' AND data->>'cleanupAfter'<=$1 ORDER BY data->>'cleanupAfter' LIMIT 50",
      [clock()],
    );
    let failed = 0;
    for (const { data } of rows) {
      try {
        const { executionId: intentId, projectId, sk, sha256, file } = data;
        const args = [intentId, sk, data.cleanupAfter];
        const claimed = await pool.query(
          "UPDATE process_records SET data=data || '{\"retiring\":true}'::jsonb WHERE execution_id=$1 AND record_key=$2 AND data->>'cleanupAfter'=$3",
          args,
        );
        if (!claimed.rowCount) continue;
        await blobs.retireReservation(
          { projectId, intentId },
          { objectId: file.attachmentId, sha256, bytes: file.size },
        );
        await pool.query(
          "DELETE FROM process_records WHERE execution_id=$1 AND record_key=$2 AND data->>'cleanupAfter'=$3",
          args,
        );
      } catch {
        // Retry the same immutable reservation next pass. One failed
        // retirement must not block cleanup for other intents.
        failed++;
      }
    }
    if (failed)
      throw new PlatformError('FILE_CLEANUP_PENDING', 'Issue file cleanup remains pending', 503);
  }
  return {
    capture,
    importFiles,
    download,
    remove,
    cleanup,
    list: (scope) => transaction(pool, async (db) => list(await access(db, scope))),
  };
}
