// Explicit local contract check for CLI upgrades. The ordinary test suite
// uses a fake executable. This test uses the native CLI with a fake provider.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { copyFile, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runQuorumCopilot } from '../../lambda/agentcore/cli/quorum-copilot.js';

test('the pinned offline Copilot CLI sends a single request with no tools', async (t) => {
  const root = await mkdtemp(path.join(await realpath(tmpdir()), 'offline-quorum-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const requests = [];
  const model = 'gpt-4.1';
  const text = '{"items":[]}';
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ url: req.url, data: JSON.parse(Buffer.concat(chunks)) });
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const [delta, reason] of [
      [{ role: 'assistant', content: text }, null],
      [{}, 'stop'],
    ]) {
      const event = {
        id: 'fixture',
        object: 'chat.completion.chunk',
        model,
        created: 1,
        choices: [{ index: 0, delta, finish_reason: reason }],
      };
      res.write('data: ' + JSON.stringify(event) + '\n\n');
    }
    res.end('data: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const { port } = server.address();
  const binary = new URL(
    import.meta.resolve('@github/copilot-' + process.platform + '-' + process.arch),
  );
  await copyFile(binary, path.join(root, 'copilot'));
  const command = path.join(root, 'fixture');
  // The CLI receives neither a login home nor a token. Permit only the
  // loopback fixture at the OS level as well on macOS.
  const sandbox =
    process.platform === 'darwin'
      ? `/usr/bin/sandbox-exec -p '(version 1)(allow default)(deny network*)(allow network-outbound (remote ip "localhost:${port}"))(deny file-read* (subpath "/Users"))'`
      : '';
  await writeFile(
    command,
    `#!/bin/sh
set -eu
unset COPILOT_GITHUB_TOKEN
export COPILOT_OFFLINE=true COPILOT_PROVIDER_TYPE=openai COPILOT_PROVIDER_WIRE_API=completions
export COPILOT_PROVIDER_BASE_URL=http://127.0.0.1:${port}/v1
exec ${sandbox} "$(dirname "$0")/copilot" "$@"
`,
    { mode: 0o700 },
  );
  const expiresAt = Date.now() + 30000;
  const result = await runQuorumCopilot({
    command,
    root,
    pathValue: '/usr/bin:/bin',
    prompt: 'Return the sample JSON.',
    model,
    lease: {
      version: 1,
      material: { type: 'github-user-token', value: 'gho_fixtureOnly' },
      expiresAt,
      authorizationExpiresAt: expiresAt,
    },
    signal: AbortSignal.timeout(30000),
  });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, '/v1/chat/completions');
  assert.equal(requests[0].data.model, model);
  assert.equal(requests[0].data.tools?.length ?? 0, 0);
  assert.deepEqual(result, { ok: true, text });
});
