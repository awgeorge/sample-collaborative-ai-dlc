import { createPublicKey } from 'node:crypto';
import { access, constants } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createQuorumWorker } from './quorum-worker.js';

// Refuse known credential injection paths even though the child environment
// is allowlisted. Metadata and network isolation still require a pool proof.
export async function loadQuorumWorker(env) {
  const forbidden = [
    'IDENTITY_ENDPOINT',
    'IDENTITY_HEADER',
    'MSI_ENDPOINT',
    'MSI_SECRET',
    'AZURE_CLIENT_SECRET',
    'AZURE_CLIENT_CERTIFICATE_PATH',
    'AZURE_FEDERATED_TOKEN_FILE',
    'GH_TOKEN',
    'GITHUB_TOKEN',
    'COPILOT_GITHUB_TOKEN',
  ];
  if (forbidden.some((name) => env[name] !== undefined))
    throw new Error('Quorum worker requires a credential-free container');
  const verificationKey = createPublicKey({
    key: Buffer.from(env.QUORUM_SESSION_PUBLIC_KEY, 'base64'),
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
  const server = await loadQuorumWorker(process.env);
  server.listen(8080, '0.0.0.0');
}
