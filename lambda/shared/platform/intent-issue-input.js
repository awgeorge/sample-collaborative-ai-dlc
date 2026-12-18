import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { ENGINE_DATA_ATTACHMENT_CHUNK_BYTES } from '../engine-data-ops.js';
import { BLOB_OPS } from '../engine-data/blob-schemas.js';
import { checkContent } from './intent-checkpoint.js';

// Only the gateway resolves the opaque object reference. Authorize on both
// sides of the read so a retracted grant cannot release even a final chunk.
export async function readIssueInput({ blobs, grant, authorize, attachmentId }) {
  const pin = await authorize(attachmentId);
  if (!pin?.ref || pin.attachmentId !== attachmentId) throw new Error('Unavailable attachment');
  const bytes = await blobs.get(grant, pin.ref, { maxBytes: pin.size });
  if (
    bytes.length !== pin.size ||
    createHash('sha256').update(bytes).digest('hex') !== pin.sha256 ||
    !isDeepStrictEqual(pin, await authorize(attachmentId))
  )
    throw new Error('Unavailable attachment');
  checkContent(bytes);
  return { bytes, pin };
}

export async function issueInputChunk({ args, grant, blobs, authorize }) {
  if (!Array.isArray(args) || args.length !== 1) throw new Error('Invalid attachment request');
  const { attachmentId, offset } = BLOB_OPS.readAttachmentChunk.parse(args[0]);
  const { bytes, pin } = await readIssueInput({ blobs, grant, authorize, attachmentId });
  if (offset >= bytes.length || offset % ENGINE_DATA_ATTACHMENT_CHUNK_BYTES !== 0)
    throw new Error('Invalid attachment offset');
  const chunk = bytes.subarray(offset, offset + ENGINE_DATA_ATTACHMENT_CHUNK_BYTES);
  const end = offset + chunk.length;
  return {
    attachmentId,
    offset,
    versionId: pin.sha256,
    totalBytes: bytes.length,
    nextOffset: end === bytes.length ? null : end,
    bytesBase64: chunk.toString('base64'),
  };
}
