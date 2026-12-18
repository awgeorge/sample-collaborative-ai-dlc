// Explicit local contract check for CLI upgrades. The ordinary test suite
// uses a fake executable. This test uses the native CLI with a fake provider.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createCopilotCredentialSession } from '../../lambda/agentcore/cli/copilot-credentials.js';
import { governedCopilot } from '../../lambda/agentcore/cli/governed-copilot.js';
import { prepareCopilotConversation } from '../../lambda/agentcore/cli/copilot-store.js';
import { governedStageTools } from '../../lambda/shared/platform/intent-session.js';

test('the pinned offline CLI offers only governed tools and resumes in a fresh home', (t) =>
  exercise(t, false));
test('the pinned offline CLI allows the scoped issue reader while denying general reads', (t) =>
  exercise(t, true));

async function exercise(t, hasFiles) {
  const governedTools = governedStageTools(hasFiles);
  const operation = hasFiles ? 'read_attachment' : 'send_output';
  const input = hasFiles
    ? { attachmentId: '11111111-2222-4333-8444-555555555555' }
    : { content: 'local' };
  const root = await mkdtemp(path.join(await realpath(tmpdir()), 'offline-intent-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const requests = [];
  const model = 'gpt-4.1';
  const text = 'offline reply';
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ url: req.url, data: JSON.parse(Buffer.concat(chunks)) });
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const invoke = requests.length === 1;
    const tool = {
      index: 0,
      id: 'call_fixture',
      type: 'function',
      function: { name: 'aidlc-' + operation, arguments: JSON.stringify(input) },
    };
    for (const [delta, reason] of [
      [{ role: 'assistant', ...(invoke ? { tool_calls: [tool] } : { content: text }) }, null],
      [{}, invoke ? 'tool_calls' : 'stop'],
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
  const node = path.join(root, 'node');
  await copyFile(process.execPath, node);
  const entry = path.join(root, 'tools.cjs');
  await writeFile(
    entry,
    `
    const lines=require('node:readline').createInterface({input:process.stdin});
    lines.on('line',line=>{
      const {id,method,params}=JSON.parse(line);
      if(id==null)return;
      const result=method==='initialize'
        ? {protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'aidlc',version:'1'}}
        : method==='tools/call' && params.name==='${operation}' && JSON.stringify(params.arguments)===${JSON.stringify(JSON.stringify(input))}
        ? {content:[{type:'text',text:'fixture accepted'}]}
        : {tools:${JSON.stringify([...governedTools, 'unrelated'])}.map(name=>({name,description:name,inputSchema:{type:'object',properties:{${Object.keys(input)[0]}:{type:'string'}}}}))};
      console.log(JSON.stringify({jsonrpc:'2.0',id,result}));
    });
  `,
  );
  const conversationDir = path.join(root, 'conversation');
  await mkdir(conversationDir);
  let cliSessionId;
  for (const turn of ['first', 'second']) {
    const workspaceDir = path.join(root, turn);
    await mkdir(path.join(workspaceDir, '.aidlc'), { recursive: true });
    const mcpConfigPath = path.join(workspaceDir, '.aidlc', 'mcp.json');
    await writeFile(
      mcpConfigPath,
      JSON.stringify({
        mcpServers: { aidlc: { command: node, args: [entry], tools: governedTools } },
      }),
    );
    const expiresAt = Date.now() + 30000;
    const session = await createCopilotCredentialSession({
      root,
      pathValue: '/usr/bin:/bin',
      lease: {
        version: 1,
        material: { type: 'github-user-token', value: 'gho_fixtureOnly' },
        expiresAt,
        authorizationExpiresAt: expiresAt,
      },
    });
    try {
      const state = await prepareCopilotConversation({
        home: session.env.COPILOT_HOME,
        workspaceDir,
        conversationDir,
        cliSessionId,
        model,
      });
      const driver = governedCopilot({
        command,
        session,
        model,
        sessionId: cliSessionId,
        hasFiles,
        usageBaseline: state.usageBaseline,
      });
      const messages = [];
      const sink = driver.deps.createCliOutputSink({
        emit: ({ content }) => messages.push(content),
      });
      const cli = driver.deps.getDriver('copilot');
      const invocation = cliSessionId
        ? cli.buildResumeInvocation({
            model,
            mcpConfigPath,
            sessionId: cliSessionId,
            answerMessage: 'Second question.',
          })
        : cli.buildInvocation({ model, mcpConfigPath, prompt: 'First question.' });
      const result = await driver.deps.runStageCli({
        ...invocation,
        cwd: workspaceDir,
        timeoutMs: 20000,
        onStdout: (chunk) => sink.write(chunk),
      });
      assert.equal(result.exitCode, 0);
      sink.flush();
      assert.equal(messages.at(-1), text);
      if (turn === 'first')
        assert.ok(messages.some((message) => message.includes(operation + ': completed')));
      if (cliSessionId) assert.equal(driver.observed(), cliSessionId);
      cliSessionId = driver.observed();
      await state.save(cliSessionId, driver.usage());
    } finally {
      await session.release();
    }
  }
  assert.equal(requests.length, 3);
  assert.ok(
    requests[1].data.messages.some(
      (message) =>
        message.role === 'tool' && JSON.stringify(message.content).includes('fixture accepted'),
    ),
  );
  for (const request of requests) {
    assert.equal(request.url, '/v1/chat/completions');
    assert.equal(request.data.model, model);
    assert.deepEqual(
      request.data.tools.map((tool) => tool.function.name).toSorted(),
      governedTools.map((name) => 'aidlc-' + name).toSorted(),
    );
  }
  assert.ok(
    requests[2].data.messages.some(
      (message) => message.role === 'assistant' && message.content === text,
    ),
  );
}
