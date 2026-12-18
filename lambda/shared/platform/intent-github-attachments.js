import { isUtf8 } from 'node:buffer';
import { mapIssue, mapIssueDiscussionComment } from '../git-providers/github-issues.js';
import { normalizeImportedAttachment } from '../attachment-validation.js';
import { MAX_ATTACHMENT_BYTES } from '../intent-attachment-keys.js';
import {
  discoverLinkedAttachments,
  downloadTrackerAttachment,
  githubAttachmentHosts,
  renderedImageUrl,
} from '../tracker-attachments.js';
import { checkContent } from './intent-checkpoint.js';
import { verifyGitHub } from './intent-github-http.js';

// Reject common provider error bodies and mislabeled uploads before any
// preview or model read. A matching signature does not make a file trusted.
function matchesType(bytes, type) {
  switch (type) {
    case 'image/png':
      return bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a';
    case 'image/jpeg':
      return bytes.subarray(0, 3).toString('hex') === 'ffd8ff';
    case 'image/webp':
      return (
        bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP'
      );
    case 'application/pdf':
      return bytes.toString('latin1', 0, 5) === '%PDF-';
    case 'application/vnd.openxmlformats-officedocument.wordprocessingml.document':
    case 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet':
      return bytes.subarray(0, 4).toString('hex') === '504b0304';
    default:
      return (
        (type.startsWith('text/') || type === 'image/svg+xml') &&
        isUtf8(bytes) &&
        !bytes.includes(0)
      );
  }
}

// Never accept a URL from the browser. Re-discover the requested upload on
// the verified issue and its comments before every individual download.
export async function readIssueAttachments({ repo, issue, request, credentials, id }) {
  const comments = [];
  let remaining = 8 * 1024 * 1024;
  for (let page = 1; ; page++) {
    verifyGitHub(page <= 10 && remaining > 0);
    const { items, more } = await request(
      '/issues/' + issue.number + '/comments?per_page=50&page=' + page,
      {
        list: true,
        rendered: Boolean(id),
        limit: remaining,
      },
    );
    remaining -= Buffer.byteLength(JSON.stringify(items));
    for (const item of items) {
      verifyGitHub(Number.isSafeInteger(item.id) && item.id > 0);
      comments.push({ ...mapIssueDiscussionComment(item), bodyHtml: item.body_html });
    }
    if (!more) break;
  }
  const candidates = discoverLinkedAttachments({
    provider: 'github',
    repository: repo,
    issue: mapIssue(issue),
    comments,
  });
  verifyGitHub(candidates.length <= 200);
  for (const file of candidates) {
    // The canonical provider path alone identifies the file. Ignore raw
    // query parameters even for credentialed github.com requests.
    const url = new URL(file.url);
    file.url = url.origin + url.pathname;
    if (
      file.url.length > 2048 ||
      /%(?:2f|5c|00|25)/i.test(url.pathname) ||
      !file.filename ||
      Buffer.byteLength(file.filename) > 255 ||
      /[\\/\p{Cc}\p{Cf}]/u.test(file.filename)
    ) {
      file.filename = 'Invalid attachment';
      file.skipReason = 'Unsupported attachment name or path.';
    }
  }
  if (!id)
    return {
      attachments: candidates.map(({ id: candidateId, filename, commentId, skipReason }) => ({
        id: candidateId,
        filename,
        commentId,
        skipReason,
      })),
    };
  const attachment = candidates.find((file) => file.id === id);
  if (!attachment)
    return { status: 'failed', reason: 'The attachment is no longer referenced by the issue.' };
  if (attachment.skipReason) return { status: 'skipped', reason: attachment.skipReason };
  const { fetchImpl, token } = credentials;
  const document = attachment.commentId
    ? comments.find((c) => c.id === attachment.commentId)
    : { bodyHtml: issue.body_html };
  const requestUrl = renderedImageUrl(attachment, [document]) || attachment.url;
  const result = await downloadTrackerAttachment({
    attachment,
    requestUrl,
    maxBytes: MAX_ATTACHMENT_BYTES,
    allowedRedirectHosts: githubAttachmentHosts,
    fetchImpl,
    request: (options) =>
      fetchImpl(requestUrl, {
        ...options,
        ...(new URL(requestUrl).origin === 'https://github.com' && {
          headers: { Authorization: 'Bearer ' + token },
        }),
      }),
  });
  if (result.status !== 'downloaded') return result;
  const descriptor = normalizeImportedAttachment(result);
  if (
    descriptor.error ||
    !matchesType(result.bytes, descriptor.value.mimeType) ||
    /[\p{Cf}]/u.test(descriptor.value.filename)
  )
    return { status: 'skipped', reason: 'Unsupported attachment name, type or size.' };
  try {
    checkContent(result.bytes, [token]);
    checkContent(Buffer.from(JSON.stringify([descriptor.value, attachment.url])), [token]);
  } catch {
    return { status: 'skipped', reason: 'The file failed workspace safety checks.' };
  }
  return {
    status: 'downloaded',
    descriptor: descriptor.value,
    bytes: result.bytes,
    source: { attachmentId: id, attachmentUrl: attachment.url, commentId: attachment.commentId },
  };
}
