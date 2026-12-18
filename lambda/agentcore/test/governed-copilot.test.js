import { randomUUID } from 'node:crypto';
import { writeFile, rm, mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { it, expect, vi } from 'vitest';
import { governedCopilot } from '../cli/governed-copilot.js';
import { createCopilotCredentialSession } from '../cli/copilot-credentials.js';
import { createGatewayProxyServer, intentGatewayFetch } from '../mcp/gateway-proxy.js';
import { getDriver } from '../cli/drivers.js';

const sessionId = randomUUID();
const model = 'pinned';
const input = { model, prompt: 'private input', mcpConfigPath: '/work/.aidlc/mcp.json' };
const adapter = (overrides = {}) =>
  governedCopilot({ command: '/usr/bin/copilot', model, secrets: [], ...overrides });
const line = (event) => JSON.stringify(event) + '\n';
const complete = { type: 'result', sessionId, exitCode: 0 };
const checkpoint = (inputTokens) => ({
  type: 'session.usage_checkpoint',
  data: {
    accountingSnapshot: {
      modelMetrics: { pinned: { usage: { inputTokens, cacheReadTokens: 10, outputTokens: 2 } } },
    },
  },
});

it('keeps the governed driver opt-in and uses stdin, pinned models and a scoped resume', () => {
  expect(() => getDriver('copilot')).toThrow();
  expect(() => adapter({ model: 'auto' })).toThrow();
  const { deps } = adapter();
  expect(() => deps.getDriver('claude')).toThrow();
  const driver = deps.getDriver('copilot');
  const invocation = driver.buildInvocation(input);
  expect(invocation.promptViaStdin).toBe(true);
  expect(invocation.args).toContain('--allow-tool=aidlc(ask_question)');
  expect(invocation.args).toContain('--deny-tool=shell');
  expect(invocation.args).not.toContain('--allow-all-tools');
  expect(invocation.args).not.toContain(input.prompt);
  expect(() => driver.buildInvocation({ ...input, model: 'other' })).toThrow();
  const resume = adapter({ sessionId }).deps.getDriver('copilot');
  expect(() => resume.buildInvocation(input)).toThrow();
  expect(() => resume.buildResumeInvocation({ ...input, sessionId: randomUUID() })).toThrow();
  const next = resume.buildResumeInvocation({ ...input, sessionId, answerMessage: 'answer' });
  expect(next.args).toContain('--resume=' + sessionId);
  expect(next.args).not.toContain('--trust-folder');
  expect(next.prompt).toBe('answer');
});

it('exposes plan approval and workspace tools only to the governed checkpoint author', () => {
  const discover = (role, checkpointOwner, mode = 'checked-approval') =>
    createGatewayProxyServer({
      client: {},
      target: 'aidlc',
      role,
      scope: { canAsk: true, checkpointOwner, policy: { planApproval: 'required' } },
      env: {
        AIDLC_INTENT_GATEWAY: 'copilot',
        AIDLC_INTENT_WORKSPACE_MODE: mode,
        AIDLC_INTENT_REPOS: JSON.stringify(['owner/repo']),
        AIDLC_INTENT_WORKSPACE_DIR: '/work',
      },
    }).registered;
  const added = [
    'request_plan_approval',
    'list_workspace',
    'read_workspace_file',
    'write_workspace_file',
    'delete_workspace_file',
    'run_workspace_checks',
  ];
  expect(discover('author', true, 'approval')).not.toContain('run_workspace_checks');
  const { args, prompt } = adapter({ workspaceMode: 'checked-approval' })
    .deps.getDriver('copilot')
    .buildInvocation(input);
  expect(prompt).toContain('request_plan_approval');
  expect(args).toEqual(
    expect.arrayContaining([
      '--deny-tool=shell',
      '--deny-tool=read',
      '--deny-tool=write',
      '--deny-tool=url',
    ]),
  );
  expect(discover('author', true)).toEqual(expect.arrayContaining(added));
  for (const name of added) expect(args).toContain('--allow-tool=aidlc(' + name + ')');
  for (const denied of [
    discover('author', false),
    discover('reviewer', true),
    discover('reader', true),
  ]) {
    expect(denied.filter((name) => added.includes(name))).toEqual([]);
  }
});

it('isolates the CLI credential and routes stdout only to the private sink', async () => {
  const root = await mkdtemp(join(tmpdir(), 'governed-'));
  const command = join(root, 'cli');
  const value = 'ghu_' + randomUUID().replaceAll('-', '');
  const session = await createCopilotCredentialSession({
    root,
    pathValue: '/usr/bin',
    lease: {
      version: 1,
      expiresAt: Date.now() + 30000,
      authorizationExpiresAt: Date.now() + 40000,
      material: { type: 'github-user-token', value },
    },
  });
  const stdout = vi.spyOn(process.stdout, 'write'),
    stderr = vi.spyOn(process.stderr, 'write');
  try {
    await writeFile(
      command,
      '#!' +
        process.execPath +
        '\n' +
        `
    if(!process.env.COPILOT_GITHUB_TOKEN||process.env.TEST_AMBIENT||process.env.COPILOT_HOME!==process.env.HOME)process.exit(1);
    process.stdin.resume();
    process.stdin.on('end',()=>{process.stdout.write('private marker');process.stderr.write('private diagnostics');});
  `,
      { mode: 0o700 },
    );
    const { deps } = adapter({ command, session });
    const onStdout = vi.fn();
    expect(
      await deps.runStageCli({
        ...deps.getDriver('copilot').buildInvocation(input),
        env: { TEST_AMBIENT: 'bad' },
        onStdout,
        cwd: root,
        captureStderrTail: 20,
      }),
    ).toMatchObject({ exitCode: 0, stderrTail: '' });
    expect(onStdout).toHaveBeenCalledWith('private marker');
    expect(
      [...stdout.mock.calls, ...stderr.mock.calls].some(([chunk]) =>
        String(chunk).includes('private'),
      ),
    ).toBe(false);
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
    await session.release();
    await rm(root, { recursive: true, force: true });
  }
});

it('restricts gateway operations by both role and stage authority and never redirects a grant', async () => {
  const names = (role, canAsk) =>
    createGatewayProxyServer({
      client: {},
      target: 'aidlc',
      role,
      scope: { canAsk },
      env: { AIDLC_INTENT_GATEWAY: 'copilot' },
    }).registered;
  expect(names('author', true).toSorted()).toEqual([
    'ask_question',
    'create_artifact',
    'send_output',
  ]);
  expect(names('author', false)).not.toContain('ask_question');
  expect(names('reader', true)).toEqual([]);
  const fetcher = vi.fn();
  const request = intentGatewayFetch('https://gateway.invalid/mcp', fetcher);
  expect(() => request('https://other.invalid/mcp')).toThrow();
  request('https://gateway.invalid/mcp', { redirect: 'follow' });
  expect(fetcher.mock.calls[0][1]).toMatchObject({ redirect: 'error', credentials: 'omit' });
});

it('decodes fragmented events and subtracts cumulative usage across resume', () => {
  const first = adapter();
  const onUsage = vi.fn(),
    emit = vi.fn(),
    onSession = vi.fn();
  const sink = first.deps.createCliOutputSink({ emit, onSession, onUsage });
  const bytes =
    line({ type: 'session.start', data: { sessionId } }) +
    line({ type: 'assistant.message', data: { content: 'hello' } }) +
    line(checkpoint(100)) +
    line(complete);
  sink.write(bytes.slice(0, 25));
  sink.write(bytes.slice(25));
  sink.flush();
  expect(onSession).toHaveBeenCalledExactlyOnceWith(sessionId);
  expect(emit).toHaveBeenCalledExactlyOnceWith({ content: 'hello', display: { type: 'message' } });
  const resumed = adapter({ sessionId, usageBaseline: first.usage() }).deps.createCliOutputSink({
    emit,
    onUsage,
  });
  resumed.write(line(checkpoint(120)) + line(complete));
  resumed.flush();
  expect(onUsage).toHaveBeenCalledTimes(2);
  expect(onUsage.mock.calls[1][0]).toMatchObject({
    tokensInput: 20,
    tokensCacheRead: 0,
    tokensOutput: 0,
  });
});

it.each([
  'wrong session',
  'malformed',
  'missing result',
  'unexpected tool',
  'denied tool',
  'unknown completion',
  'wrong model',
  'duplicate result',
  'secret',
  'lower totals',
])('stops on %s', (mode) => {
  const token = randomUUID();
  const emit = vi.fn();
  const sink = adapter({
    sessionId,
    secrets: [token],
    usageBaseline: { sessionId, models: { pinned: { tokensInput: 100 } } },
  }).deps.createCliOutputSink({ emit });
  if (mode === 'wrong session')
    sink.write(line({ type: 'session.resume', data: { sessionId: randomUUID() } }));
  if (mode === 'malformed') sink.write('broken\n');
  if (mode === 'unexpected tool')
    sink.write(
      line({ type: 'tool.execution_start', data: { toolCallId: '1', toolName: 'shell' } }),
    );
  if (mode === 'denied tool')
    sink.write(
      line({
        type: 'tool.execution_start',
        data: { toolCallId: '1', toolName: 'aidlc-send_output' },
      }),
    );
  if (['denied tool', 'unknown completion'].includes(mode))
    sink.write(
      line({
        type: 'tool.execution_complete',
        data: { toolCallId: '1', success: mode !== 'denied tool' },
      }),
    );
  if (mode === 'wrong model')
    sink.write(line({ type: 'assistant.usage', data: { model: 'other' } }));
  if (mode === 'duplicate result') sink.write(line(complete));
  if (mode === 'secret') sink.write(line({ type: 'assistant.message', data: { content: token } }));
  if (mode === 'lower totals') sink.write(line(checkpoint(20)));
  if (mode !== 'missing result') sink.write(line(complete));
  expect(() => sink.flush()).toThrow();
  expect(emit).not.toHaveBeenCalled();
});
