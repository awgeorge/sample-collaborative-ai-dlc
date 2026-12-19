import { randomUUID } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
  symlink,
  appendFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { it, expect, afterEach } from 'vitest';
import { prepareCopilotConversation } from '../cli/copilot-store.js';

const roots = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { force: true, recursive: true });
});
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'copilot-store-'));
  roots.push(root);
  const options = {
    home: root,
    workspaceDir: join(root, 'workspace'),
    conversationDir: join(root, 'conversation'),
    model: 'chosen',
    secrets: [randomUUID()],
  };
  await mkdir(options.conversationDir);
  const id = randomUUID();
  const dir = join(root, 'session-state', id);
  await mkdir(dir, { recursive: true });
  const file = join(dir, 'events.jsonl');
  const history =
    [
      { type: 'session.start', data: { sessionId: id, context: { cwd: options.workspaceDir } } },
      { type: 'user.message', data: { content: 'initial' } },
    ]
      .map((e) => JSON.stringify(e))
      .join('\n') + '\n';
  return { options, dir, id, file, history, state: await prepareCopilotConversation(options) };
}
it('moves only selected history and usage to a new credential home and requires a fresh turn', async () => {
  const { options, dir, file, id, history, state } = await fixture();
  await writeFile(file, history);
  await writeFile(join(dir, 'debug.log'), options.secrets[0]);
  const usage = { sessionId: id, models: { chosen: { tokensInput: 7 } } };
  await state.save(id, usage);
  expect(await readdir(options.conversationDir)).toEqual(['copilot.json']);
  const home = join(options.home, 'other');
  await mkdir(home);
  const workspaceDir = join(home, 'fresh workspace');
  const resumed = await prepareCopilotConversation({
    ...options,
    home,
    cliSessionId: id,
    workspaceDir,
  });
  expect(resumed.usageBaseline).toEqual(usage);
  const restored = join(home, 'session-state', id);
  expect((await readdir(restored)).toSorted()).toEqual(['events.jsonl', 'workspace.yaml']);
  const events = join(restored, 'events.jsonl');
  expect(await readFile(events, 'utf8')).toContain(workspaceDir);
  await expect(resumed.save(id, usage)).rejects.toThrow();
  await appendFile(
    events,
    JSON.stringify({ type: 'user.message', data: { content: 'next' } }) + '\n',
  );
  await resumed.save(id, usage);
  expect(await readFile(join(options.conversationDir, 'copilot.json'), 'utf8')).toContain('next');
});
it.each(['invalid', 'linked', 'secret', 'wrong session', 'usage', 'missing'])(
  'rejects %s conversation evidence',
  async (mode) => {
    const { options, file, id, history, state } = await fixture();
    if (mode === 'linked') {
      await writeFile(join(options.home, 'other'), history);
      await symlink(join(options.home, 'other'), file);
    } else if (mode !== 'missing') {
      const text =
        mode === 'invalid'
          ? '{'
          : mode === 'secret'
            ? history.replace('initial', options.secrets[0])
            : mode === 'wrong session'
              ? history.replace(id, randomUUID())
              : history;
      await writeFile(file, text);
    }
    await expect(
      state.save(
        id,
        mode === 'usage' ? { sessionId: id, models: { other: { tokensInput: 1 } } } : undefined,
      ),
    ).rejects.toThrow();
    expect(await readdir(options.conversationDir)).toEqual([]);
  },
);
