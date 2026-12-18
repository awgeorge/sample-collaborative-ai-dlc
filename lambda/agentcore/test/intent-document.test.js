import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { it, expect, vi } from 'vitest';
import { createIntentMcpClient } from '../mcp/gateway-proxy.js';
import { GRANT_HEADER } from '../mcp/gateway-session.js';
import { attachmentTypes } from '../../shared/attachment-validation.js';

const unavailable = 'Intent tool unavailable';
async function setup({ onTestFinished }, extension = '.docx') {
  const referenceDir = await mkdtemp(join(tmpdir(), 'intent-documents-'));
  onTestFinished(() => rm(referenceDir, { recursive: true, force: true }));
  const attachmentId = randomUUID();
  const path = join(referenceDir, attachmentId + '-report' + extension);
  const bytes = Buffer.from('PK\x03\x04document body');
  await writeFile(path, bytes);
  const document = {
    attachmentId,
    mimeType: attachmentTypes.get(extension),
    size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
  const input = { name: 'aidlc___read_attachment', arguments: { attachmentId } };
  const grant = randomUUID();
  const fetcher = vi.fn(async () => Response.json({ document }));
  const extract = vi.fn(async () => Buffer.from('## Report'));
  const client = createIntentMcpClient({
    endpoint: 'https://gateway.invalid/mcp',
    headers: { [GRANT_HEADER]: grant },
    referenceDir,
    fetcher,
    extract,
  });
  return { path, bytes, document, grant, fetcher, extract, call: () => client.callTool(input) };
}

it('rejects ambiguous, substituted and symlinked files before starting a parser', async (ctx) => {
  const { path, bytes, document, extract, call } = await setup(ctx);
  await writeFile(path, Buffer.alloc(bytes.length));
  await expect(call()).rejects.toThrow(unavailable);
  await writeFile(path, bytes);
  await writeFile(path + '.copy', bytes);
  await expect(call()).rejects.toThrow(unavailable);
  await rm(path + '.copy');
  document.sha256 = '0'.repeat(64);
  await expect(call()).rejects.toThrow(unavailable);
  document.sha256 = createHash('sha256').update(bytes).digest('hex');
  document.mimeType = 'application/pdf';
  await expect(call()).rejects.toThrow(unavailable);
  document.mimeType = attachmentTypes.get('.docx');
  await rm(path);
  const target = join(dirname(path), 'other');
  await writeFile(target, bytes);
  await symlink(target, path);
  await expect(call()).rejects.toThrow(unavailable);
  expect(extract).not.toHaveBeenCalled();
});

it('discards private failures, sensitive text, malformed output and oversized Markdown', async (ctx) => {
  const { call, extract, grant } = await setup(ctx);
  extract.mockRejectedValueOnce(new Error('private parser failure'));
  await expect(call()).rejects.toThrow(unavailable);
  for (const text of [
    grant,
    'https://user:password@example.invalid',
    ' ',
    'a\0b',
    Buffer.from([0xff]),
    Buffer.alloc(1024 * 1024 + 1, 65),
  ]) {
    extract.mockResolvedValueOnce(Buffer.from(text));
    await expect(call()).rejects.toThrow(unavailable);
  }
  expect(JSON.parse((await call()).content[0].text)).toEqual({
    untrustedText: '## Report',
    nextOffset: null,
  });
});

it('permits one conversion at a time and discards a result if the pin changed', async (ctx) => {
  const { call, bytes, document, extract, fetcher } = await setup(ctx, '.xlsx');
  const started = Promise.withResolvers();
  const result = Promise.withResolvers();
  extract.mockImplementationOnce(() => {
    started.resolve();
    return result.promise;
  });
  const first = call();
  await started.promise;
  await expect(call()).rejects.toThrow(unavailable);
  expect(extract).toHaveBeenCalledExactlyOnceWith('xlsx', bytes);
  document.attachmentId = randomUUID();
  result.resolve(Buffer.from('unavailable'));
  await expect(first).rejects.toThrow(unavailable);
  await expect(call()).rejects.toThrow(unavailable);
  expect(extract).toHaveBeenCalledOnce();
  const legacy = { content: [{ type: 'text', text: 'workspace only' }] };
  fetcher.mockResolvedValueOnce(Response.json(legacy));
  await expect(call()).resolves.toEqual(legacy);
});
