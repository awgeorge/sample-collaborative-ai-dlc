import { randomUUID } from 'node:crypto';
import { renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  approvalFile,
  proposeCatalog,
  verifiedCatalog,
} from '../lambda/agentcore/checks/intent-npm-catalog.js';

const root = fileURLToPath(new URL('../', import.meta.url));

// Recording creates a reviewable Git diff only. The protected publication
// jobs require an independently approved digest for the exact same bytes.
export function npmReview(args, directory = root) {
  const [action, expected] = args;
  if (
    !['propose', 'record', 'verify'].includes(action) ||
    args.length !== (action === 'record' ? 2 : 1)
  )
    throw new Error('Expected propose, record <reviewed-sha256> or verify');
  const { bytes, sha256 } =
    action === 'verify' ? verifiedCatalog(directory) : proposeCatalog(directory);
  if (action === 'record') {
    if (expected !== sha256) throw new Error('The proposed npm catalog changed before recording');
    const file = join(directory, approvalFile);
    const temp = file + '.' + randomUUID();
    try {
      writeFileSync(temp, bytes, { flag: 'wx' });
      renameSync(temp, file);
    } finally {
      rmSync(temp, { force: true });
    }
  }
  return { sha256, bytes };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { sha256, bytes } = npmReview(process.argv.slice(2));
  if (process.argv[2] === 'propose') process.stdout.write(bytes);
  console.log('Intent npm catalog SHA-256', sha256);
}
