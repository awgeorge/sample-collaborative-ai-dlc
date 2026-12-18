import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { ENGINE_DATA_ATTACHMENT_CHUNK_BYTES } from '../engine-data-ops.js';
import { BLOB_OPS } from '../engine-data/blob-schemas.js';
import { attachmentTypes } from '../attachment-validation.js';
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

// Only a converter-capable worker opts into the private descriptor response.
export const documentHeader = 'x-aidlc-markitdown';
export const documentKind = (mimeType) =>
  ['pdf', 'docx', 'xlsx'].find((kind) => attachmentTypes.get('.' + kind) === mimeType);

export function untrustedTextPage(text, offset = 0) {
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset >= text.length ||
    /[\uDC00-\uDFFF]/.test(text[offset])
  )
    throw new Error('Invalid offset');
  let end = Math.min(text.length, offset + 8000);
  if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
  return [
    {
      type: 'text',
      text: JSON.stringify({
        untrustedText: text.slice(offset, end),
        nextOffset: end < text.length ? end : null,
      }),
    },
  ];
}

// A model can request a bounded excerpt, never an arbitrary workspace path.
// The gateway returns markup as inert UTF-8 data. Conversion stays in the worker.
export function issueToolContent({ pin, bytes }, offset = 0) {
  const { mimeType } = pin;
  if (mimeType.startsWith('text/') || mimeType === 'image/svg+xml') {
    const text = new TextDecoder('utf8', { fatal: true }).decode(bytes);
    return untrustedTextPage(text, offset);
  }
  if (
    !offset &&
    bytes.length <= 1024 * 1024 &&
    ['image/png', 'image/jpeg', 'image/webp'].includes(mimeType)
  )
    return [{ type: 'image', mimeType, data: bytes.toString('base64') }];
  return [
    {
      type: 'text',
      text: 'This reference is available in the workspace only. Tell the user its contents could not be inspected.',
    },
  ];
}
