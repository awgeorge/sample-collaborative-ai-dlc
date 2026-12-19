import { hash } from 'node:crypto';
import { open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { PlatformError } from '../lambda/shared/platform/contracts.js';

export async function readPlatformJson(file, options) {
  return (await readPlatformJsonFile(file, options)).value;
}

export async function readPlatformJsonFile(file, { code, kind, maxBytes = 128 * 1024 * 1024 }) {
  const invalid = () =>
    new PlatformError(
      code,
      `An explicit regular ${kind} JSON file within the size limit is required`,
    );
  if (!file) throw invalid();
  const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > maxBytes) throw invalid();
    const chunks = [];
    let size = 0;
    for await (const chunk of handle.createReadStream({ autoClose: false, end: maxBytes })) {
      size += chunk.length;
      if (size > maxBytes) throw invalid();
      chunks.push(chunk);
    }
    try {
      const bytes = Buffer.concat(chunks);
      return {
        bytes,
        value: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)),
        sha256: hash('sha256', bytes),
      };
    } catch {
      throw new PlatformError(code, `Expected a valid UTF-8 JSON ${kind} file`);
    }
  } finally {
    await handle.close();
  }
}
