import { createPublicKey } from 'node:crypto';
import { access, constants } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createQuorumWorker } from './quorum-worker.js';

export async function loadQuorumWorker(publicKey) {
  const verificationKey = createPublicKey({
    key: Buffer.from(publicKey, 'base64'),
    format: 'der',
    type: 'spki',
  });
  const command = fileURLToPath(
    new URL('./node_modules/@github/copilot-linux-x64/copilot', import.meta.url),
  );
  await access(command, constants.X_OK);
  return createQuorumWorker({ verificationKey, command, root: '/tmp' });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const server = await loadQuorumWorker(process.env.QUORUM_SESSION_PUBLIC_KEY);
  server.listen(8080, '0.0.0.0');
}
