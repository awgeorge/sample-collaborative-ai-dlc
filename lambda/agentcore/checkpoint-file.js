import { constants } from 'node:fs';
import { open, lstat } from 'node:fs/promises';

export async function readCheckpointFile(full, limit, stat) {
  stat ??= await lstat(full);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit)
    throw new Error('Unsupported workspace entry');
  const handle = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await handle.stat();
    if (
      !opened.isFile() ||
      opened.nlink !== 1 ||
      stat.ino !== opened.ino ||
      stat.dev !== opened.dev ||
      stat.size !== opened.size
    )
      throw new Error('Workspace entry changed');
    const bytes = Buffer.alloc(stat.size + 1);
    let size = 0;
    while (size < bytes.length) {
      const { bytesRead } = await handle.read(bytes, size, bytes.length - size);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size !== stat.size) throw new Error('Workspace entry changed');
    return bytes.subarray(0, size);
  } finally {
    await handle.close();
  }
}
