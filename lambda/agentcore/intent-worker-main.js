import { createPublicKey } from 'node:crypto';
import { access, constants, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import approval from '../shared/platform/intent-npm-approval.json' with { type: 'json' };
import { privateIntentPost } from './intent-private-http.js';
import { createIntentWorker } from './intent-worker.js';
import { installProcessGroupShutdown } from './cli/spawn.js';
import {
  hostedIntentEndpoints,
  intentRuntimeVersion,
} from '../shared/platform/azure/intent-routes.js';

const asset = (name) => fileURLToPath(new URL(name, import.meta.url));

// The trusted worker receives a verification key and routing metadata only.
// Network and metadata isolation must also be enforced by the session pool.
export async function loadIntentWorker(env, { fetcher = privateIntentPost } = {}) {
  if (
    env.RUNTIME_MCP_CREDENTIALS !== 'gateway_only' ||
    Object.keys(env).some((key) =>
      /^(?:AZURE_|AWS_|IDENTITY_|MSI_|GITHUB_|GH_|COPILOT_|ENGINE_DATA_FUNCTION$|AIDLC_|NODE_OPTIONS$|NODE_TLS_REJECT_UNAUTHORIZED$|NODE_EXTRA_CA_CERTS$|LD_PRELOAD$|.*(?:TOKEN|PASSWORD|SECRET|PRIVATE_KEY)$)/i.test(
        key,
      ),
    )
  )
    throw new Error('Intent worker requires a credential-free gateway-only container');
  const endpoints = hostedIntentEndpoints(env);
  const encoded = env.INTENT_SESSION_PUBLIC_KEY;
  const verificationKey = createPublicKey({
    key: Buffer.from(encoded, 'base64'),
    type: 'spki',
    format: 'der',
  });
  if (verificationKey.export({ type: 'spki', format: 'der' }).toString('base64') !== encoded)
    throw new Error('Expected an exact intent verification key');
  const runtimeVersion = intentRuntimeVersion(
    (await readFile(asset('runtime-version'), 'utf8')).trim(),
  );
  const catalog = await readFile(asset('checks/npm-approval.json'), 'utf8');
  if (catalog !== JSON.stringify(approval, null, 2) + '\n')
    throw new Error('Worker npm catalog differs from the bundled approval');
  const copilotCommand = asset('node_modules/@github/copilot-linux-x64/copilot');
  await access(copilotCommand, constants.X_OK);
  await access(asset('.markitdown/bin/python'), constants.X_OK);
  for (const name of [
    'checks/intent-check-runner.js',
    'checks/lib.es2022.d.ts',
    'mcp/gateway-proxy.js',
    'mcp/stdio-relay.js',
    'mcp/intent-document.py',
    'prompts/mcp-execution-annex.md',
    'prompts/invoke-dialect-annex.md',
  ])
    await access(asset(name), constants.R_OK);
  return createIntentWorker({
    verificationKey,
    ...endpoints,
    runtimeVersion,
    copilotCommand,
    fetcher,
    root: '/tmp',
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const server = await loadIntentWorker(process.env);
  installProcessGroupShutdown();
  server.listen(8080, '0.0.0.0');
}
