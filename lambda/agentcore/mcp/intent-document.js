import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, readdir } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, promisify } from 'node:util';
import { z } from 'zod';
import { MAX_ATTACHMENT_BYTES } from '../../shared/intent-attachment-keys.js';
import { checkContent } from '../../shared/platform/intent-checkpoint.js';
import { matchesType } from '../../shared/platform/intent-file-content.js';
import { documentKind, untrustedTextPage } from '../../shared/platform/intent-issue-input.js';

const descriptor = z
  .object({
    attachmentId: z.string().uuid(),
    mimeType: z.string(),
    size: z.number().int().positive().max(MAX_ATTACHMENT_BYTES),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
const outputLimit = 1024 * 1024;
const run = promisify(execFile);

async function convert(kind, bytes) {
  const pending = run(
    fileURLToPath(new URL('../.markitdown/bin/python', import.meta.url)),
    ['-I', '-B', fileURLToPath(new URL('./intent-document.py', import.meta.url)), kind],
    {
      cwd: '/',
      env: { OPENBLAS_NUM_THREADS: '1', OMP_NUM_THREADS: '1' },
      encoding: 'buffer',
      maxBuffer: outputLimit,
      timeout: 15000,
      killSignal: 'SIGKILL',
    },
  );
  // A parser that fails early can close stdin before the write finishes.
  pending.child.stdin.on('error', () => pending.child.kill('SIGKILL'));
  pending.child.stdin.end(bytes);
  return (await pending).stdout;
}

// Resolve only the worker-created UUID prefix. Neither the manifest nor a
// model-supplied filename can select a path. Hash the exact bytes sent to stdin.
async function verifiedBytes(directory, pin) {
  const names = (await readdir(directory)).filter((name) =>
    name.startsWith(pin.attachmentId + '-'),
  );
  if (names.length !== 1) throw new Error();
  const file = await open(
    join(directory, names[0]),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size !== pin.size) throw new Error();
    const bytes = Buffer.alloc(pin.size);
    const { bytesRead } = await file.read(bytes);
    if (
      bytesRead !== pin.size ||
      !matchesType(bytes, pin.mimeType) ||
      createHash('sha256').update(bytes).digest('hex') !== pin.sha256
    )
      throw new Error();
    return bytes;
  } finally {
    await file.close();
  }
}

// Per proxy, keep at most one decoded document for paging. Every call already
// went through the live gateway. A slow conversion needs a fresh check as well.
export function createDocumentReader({ directory, grant, extract = convert }) {
  if (!isAbsolute(directory)) throw new Error('Invalid reference directory');
  let cached;
  let busy = false;
  return async (args, document, recheck) => {
    const pin = descriptor.parse(document);
    const kind = documentKind(pin.mimeType);
    if (!kind || pin.attachmentId !== args.attachmentId || busy) throw new Error();
    if (!isDeepStrictEqual(cached?.pin, pin)) {
      busy = true;
      try {
        const bytes = await verifiedBytes(directory, pin);
        const output = await extract(kind, bytes);
        if (!output.length || output.length > outputLimit || output.includes(0)) throw new Error();
        checkContent(output, [grant]);
        const text = new TextDecoder('utf-8', { fatal: true }).decode(output);
        if (!text.trim() || !isDeepStrictEqual(pin, (await recheck()).document)) throw new Error();
        cached = { pin, text };
      } finally {
        busy = false;
      }
    }
    return { content: untrustedTextPage(cached.text, args.offset) };
  };
}
