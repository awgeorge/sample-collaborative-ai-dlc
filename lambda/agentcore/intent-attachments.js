import { constants } from 'node:fs';
import { mkdir, open } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { validateAttachmentDescriptor } from '../shared/attachment-validation.js';
import { MAX_ATTACHMENTS, MAX_ATTACHMENT_TOTAL_BYTES } from '../shared/intent-attachment-keys.js';
import { checkContent } from '../shared/platform/intent-checkpoint.js';
import { readAttachmentChunks, writeAttachmentFiles } from './attachments.js';

const invalid = () => new Error('Invalid hosted attachment');

// A restored repository must never supply a manifest, reference tree or
// parent link. Only the isolated worker creates this runtime directory.
export async function prepareIssueFiles({ workspaceDir, attachments, blobs, secrets }) {
  if (!Array.isArray(attachments) || !attachments.length || attachments.length > MAX_ATTACHMENTS)
    throw invalid();
  const seen = new Set();
  let remaining = MAX_ATTACHMENT_TOTAL_BYTES;
  for (const file of attachments) {
    if (
      validateAttachmentDescriptor(file).error ||
      !Number.isSafeInteger(file.size) ||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(file.attachmentId) ||
      !/^[a-f0-9]{64}$/.test(file.sha256) ||
      seen.has(file.attachmentId)
    )
      throw invalid();
    seen.add(file.attachmentId);
    remaining -= file.size;
    if (remaining < 0) throw invalid();
  }
  await mkdir(join(workspaceDir, '.aidlc'), { mode: 0o700 });
  const saved = await writeAttachmentFiles(workspaceDir, attachments, async (file) => {
    const bytes = await readAttachmentChunks(blobs, file, file.sha256);
    if (createHash('sha256').update(bytes).digest('hex') !== file.sha256) throw invalid();
    checkContent(bytes, secrets);
    return bytes;
  });
  for (const reference of saved.attachments) reference.hosted = true;
  const handle = await open(
    saved.dir,
    constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_RDONLY,
  );
  return {
    dir: saved.dir,
    materializeAttachments: async () => saved,
    async dispose() {
      // Restore owner write access for non-root cleanup through the original
      // directory handle, never through a path the stage could have replaced.
      try {
        await handle.chmod(0o700);
      } finally {
        await handle.close();
      }
    },
  };
}
