import { generateKeyPairSync, sign } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createQuorumWorker } from '../../../agentcore/quorum-worker.js';

export async function localQuorumWorker() {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const root = await mkdtemp(path.join(tmpdir(), 'quorum-session-'));
  const command = path.join(root, 'fake.cjs');
  await writeFile(
    command,
    `#!${process.execPath}
    let prompt = '';
    process.stdin.on('data', (chunk) => prompt += chunk);
    process.stdin.on('end', () => {
      if (!prompt || process.argv.at(-1) !== 'pinned' ||
          process.env.COPILOT_GITHUB_TOKEN !== 'gho_fixtureOnly') process.exit(1);
      if (prompt === 'hang') return setTimeout(() => {}, 30000);
      console.log(JSON.stringify({ type: 'assistant.message', data: { content: '{"items":[]}' } }));
      console.log(JSON.stringify({ type: 'result', exitCode: 0 }));
    });
  `,
    { mode: 0o700 },
  );
  const server = createQuorumWorker({ verificationKey: publicKey, command, root });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    url: 'http://127.0.0.1:' + server.address().port,
    sign: async (bytes) => sign('sha256', bytes, privateKey),
    files: () => readdir(root),
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await rm(root, { recursive: true, force: true });
    },
  };
}

export const workerRequest = () => ({
  model: 'pinned',
  prompt: 'test',
  lease: {
    version: 1,
    material: { type: 'github-user-token', value: 'gho_fixtureOnly' },
    expiresAt: Date.now() + 15000,
    authorizationExpiresAt: Date.now() + 30000,
  },
});
