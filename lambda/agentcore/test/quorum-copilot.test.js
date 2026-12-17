import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runQuorumCopilot } from '../cli/quorum-copilot.js';

let root, command;
beforeEach(async () => {
  root = await mkdtemp(path.join(await realpath(tmpdir()), 'quorum-worker-'));
  command = path.join(root, 'fake.cjs');
  await writeFile(
    command,
    `#!${process.execPath}
    const { argv, env, stdin } = process;
    const fs = require('node:fs');
    const emit = (event) => console.log(JSON.stringify(event));
    let prompt = '';
    stdin.setEncoding('utf8');
    stdin.on('data', (chunk) => prompt += chunk);
    stdin.on('end', () => {
      const token = env.COPILOT_GITHUB_TOKEN;
      console.error('private stderr', token);
      const result = { type: 'result', exitCode: 0 };
      const content = JSON.stringify({
        args: argv.slice(2), prompt, cwd: process.cwd(), home: env.HOME,
        fresh: !fs.readdirSync('.').length && env.COPILOT_HOME === env.HOME && env.TMPDIR === env.HOME,
        names: Object.keys(env), correctUser: token === 'gho_' + prompt,
      });
      const message = { type: 'assistant.message', data: { content } };
      emit({ type: 'assistant.message_delta', data: { deltaContent: 'ignored' } });
      switch (prompt) {
        case 'cancel':
        case 'expire':
        case 'descendant': {
          const child = require('node:child_process').spawn(process.execPath,
            ['-e', 'setTimeout(() => {}, 10000)'], { stdio: 'inherit' });
          fs.writeFileSync(__dirname + '/started', String(child.pid));
          if (prompt !== 'descendant') return;
          child.unref();
          break;
        }
        case 'missing': return emit(result);
        case 'partial': return emit(message);
        case 'junk': console.log('invalid'); break;
        case 'invalid-utf8': process.stdout.write(Buffer.from([255])); break;
        case 'overflow': process.stdout.write(' '.repeat(9 * 1024 * 1024)); break;
        case 'mcp': emit({ type: 'session.mcp_servers_loaded', data: { servers: [{ status: 'connected' }] } }); break;
        case 'model-failure': emit({ type: 'model.call_final_result', data: { result: 'error' } }); break;
        case 'tool': emit({ type: 'tool.execution_start' }); break;
        case 'request': message.data.toolRequests = [{}]; break;
        case 'switched': emit({ type: 'assistant.usage', data: { model: 'other' } }); break;
        case 'error': emit({ type: 'session.error', data: { message: token } }); break;
        case 'reflected': message.data.content = token; break;
        case 'large': message.data.content = '🍋'.repeat(65537); break;
        case 'exit': process.exitCode = 1; break;
        case 'failed': result.exitCode = 1; break;
        case 'duplicate': emit(message); break;
      }
      emit(message);
      emit(result);
      if (prompt === 'trailing') emit(message);
    });
  `,
    { mode: 0o700 },
  );
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

const lease = (user = 'fixture', ttl = 15000) => ({
  version: 1,
  material: { type: 'github-user-token', value: 'gho_' + user },
  expiresAt: Date.now() + ttl,
  authorizationExpiresAt: Date.now() + 30000,
});
const run = (prompt, options) =>
  runQuorumCopilot({
    root,
    command,
    pathValue: '/usr/bin:/bin',
    model: 'pinned-1.2',
    prompt,
    lease: lease(),
    signal: new AbortController().signal,
    ...options,
  });

it('gives concurrent users fresh private directories, only their token, and a tool-free turn via stdin', async () => {
  for (const name of ['GITHUB_TOKEN', 'AZURE_CLIENT_SECRET', 'NODE_OPTIONS', 'GH_TOKEN'])
    vi.stubEnv(name, 'ambient');
  const users = ['fixtureA', 'fixtureB'];
  const responses = await Promise.all(users.map((user) => run(user, { lease: lease(user) })));
  const homes = new Set();
  responses.forEach((response, i) => {
    expect(response.ok).toBe(true);
    const data = JSON.parse(response.text);
    expect(data).toMatchObject({ fresh: true, correctUser: true, prompt: users[i] });
    expect(data.cwd).toBe(path.join(data.home, 'work'));
    homes.add(data.home);
    expect(data.names).toContain('COPILOT_GITHUB_TOKEN');
    expect(data.names).not.toContain('AZURE_CLIENT_SECRET');
    expect(data.names.join(' ')).not.toMatch(/(?:^| )(GH_TOKEN|GITHUB_TOKEN|NODE_OPTIONS)(?: |$)/);
    expect(data.args).toEqual(
      expect.arrayContaining([
        '--model',
        'pinned-1.2',
        '--available-tools=ask_user',
        '--disable-builtin-mcps',
        '--no-custom-instructions',
        '--no-remote-export',
        '--no-ask-user',
        '--deny-tool=shell',
      ]),
    );
    expect(data.args.join(' ')).not.toMatch(/fixture|--allow|--resume|--additional-mcp/);
  });
  expect(homes.size).toBe(2);
  expect(await readdir(root)).toEqual(['fake.cjs']);
});

it.each([
  'missing',
  'partial',
  'junk',
  'invalid-utf8',
  'overflow',
  'tool',
  'mcp',
  'model-failure',
  'request',
  'switched',
  'error',
  'reflected',
  'large',
  'exit',
  'failed',
  'duplicate',
  'trailing',
])('discards %s output without returning diagnostics or leaving state', async (prompt) => {
  expect(await run(prompt)).toEqual({ ok: false });
  expect(await readdir(root)).toEqual(['fake.cjs']);
});

it('rejects invalid inputs, expired authorization, pre-cancellation and spawn errors', async () => {
  for (const options of [
    { model: 'AUTO' },
    { model: '--help' },
    { prompt: 'ü'.repeat(1024 * 1024 + 1) },
    { lease: lease('fixture', -1) },
    { lease: { ...lease(), authorizationExpiresAt: 1 } },
    { lease: { ...lease(), material: { type: 'api-key', value: 'other' } } },
    { signal: AbortSignal.abort() },
    { command: 'copilot' },
    { command: command + '.missing' },
  ])
    expect(await run('fixture', options)).toEqual({ ok: false });
  expect(await readdir(root)).toEqual(['fake.cjs']);
});

it.each(['cancel', 'expire', 'descendant'])(
  'reaps the process group on %s and releases the home',
  async (prompt) => {
    const controller = new AbortController();
    const pending = run(prompt, {
      signal: controller.signal,
      lease: lease('fixture', prompt === 'expire' ? 1000 : 10000),
    });
    const pid = await vi.waitFor(
      async () => {
        const value = Number(await readFile(path.join(root, 'started'), 'utf8'));
        expect(value).toBeGreaterThan(1);
        return value;
      },
      { timeout: 2500 },
    );
    if (prompt === 'cancel') controller.abort();
    expect((await pending).ok).toBe(prompt === 'descendant');
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(/ESRCH/));
    expect(await readdir(root)).toEqual(['fake.cjs', 'started']);
  },
);
