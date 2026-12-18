import { mergeIntentWorkspace } from '../intent-checkpoint.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  mkdtemp,
  mkdir,
  writeFile,
  rm,
  symlink,
  link,
  readFile,
  stat,
  readdir,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, it, expect } from 'vitest';
import {
  captureIntentCheckpoint,
  restoreIntentCheckpoint,
} from '../../../agentcore/intent-checkpoint.js';
import { validateCheckpoint, checkpointLimit } from '../intent-checkpoint.js';

const roots = [];
const fresh = async () => {
  const root = await mkdtemp(join(tmpdir(), 'checkpoint-'));
  roots.push(root);
  return root;
};
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
const git = async (cwd, ...args) =>
  (
    await promisify(execFile)('git', args, {
      cwd,
      env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    })
  ).stdout.trim();
const dispatchId = 'a'.repeat(64);
const stageInstanceId = 'plan-0';
const repos = ['owner/sample'];
const session = { cli: 'copilot', cliSessionId: randomUUID() };

it('recovers Git, dirty files and conversation in a new session with a clean origin', async () => {
  const root = await fresh();
  const { workspaceDir: dir, conversationDir } = await restoreIntentCheckpoint({ root });
  await git(dir, 'init', '-b', 'main');
  await writeFile(join(dir, 'tracked'), 'v1');
  await git(dir, 'add', 'tracked');
  await git(
    dir,
    '-c',
    'user.name=Local',
    '-c',
    'user.email=local@example.invalid',
    'commit',
    '-m',
    'test',
  );
  const head = await git(dir, 'rev-parse', 'HEAD');
  const secret = randomUUID();
  await git(dir, 'remote', 'add', 'origin', 'https://user:' + secret + '@example.invalid');
  await writeFile(join(dir, 'tracked'), 'v2');
  await writeFile(join(dir, 'new'), Buffer.from([255, 0, 1]), { mode: 0o700 });
  await mkdir(join(dir, 'empty'));
  await writeFile(join(conversationDir, 'messages'), 'decision');
  const checkpoint = await captureIntentCheckpoint({
    root,
    dispatchId,
    stageInstanceId,
    ...session,
    secrets: [secret],
  });
  await rm(root, { recursive: true });
  const restore = { checkpoint, sourceId: dispatchId, stageInstanceId, resume: true, repos };
  const restored = await restoreIntentCheckpoint({ ...restore, root: await fresh() });
  expect(restored).toMatchObject(session);
  expect(await readFile(join(restored.conversationDir, 'messages'), 'utf8')).toBe('decision');
  expect(await git(restored.workspaceDir, 'remote', 'get-url', 'origin')).toBe(
    'https://github.com/owner/sample.git',
  );
  expect(await git(restored.workspaceDir, 'rev-parse', 'HEAD')).toBe(head);
  expect(await git(restored.workspaceDir, 'status', '--porcelain')).toBe('M tracked\n?? new');
  expect(await readFile(join(restored.workspaceDir, 'new'))).toEqual(Buffer.from([255, 0, 1]));
  expect((await stat(join(restored.workspaceDir, 'new'))).mode & 0o100).toBeTruthy();
  expect(await readdir(join(restored.workspaceDir, 'empty'))).toEqual([]);
  const next = await restoreIntentCheckpoint({
    ...restore,
    root: await fresh(),
    resume: false,
    stageInstanceId: 'design',
  });
  expect(await readdir(next.conversationDir)).toEqual([]);
  expect(await readFile(join(next.workspaceDir, 'tracked'), 'utf8')).toBe('v2');
  for (const override of [
    { stageInstanceId: 'design' },
    { sourceId: 'b'.repeat(64) },
    { repos: [] },
  ]) {
    await expect(
      restoreIntentCheckpoint({ ...restore, root: await fresh(), ...override }),
    ).rejects.toThrow();
  }
});

it.each(['symlink', 'hardlink', 'secret', 'oversize', 'missing history'])(
  'rejects %s during capture',
  async (kind) => {
    const root = await fresh();
    const { workspaceDir } = await restoreIntentCheckpoint({ root });
    const secret = randomUUID();
    const target = join(workspaceDir, 'file');
    const source = join(root, 'outside');
    await writeFile(source, 'private');
    if (kind === 'symlink') await symlink(source, target);
    if (kind === 'hardlink') await link(source, target);
    if (kind === 'secret') await writeFile(target, secret);
    if (kind === 'oversize') await writeFile(target, Buffer.alloc(checkpointLimit));
    await expect(
      captureIntentCheckpoint({
        root,
        dispatchId,
        stageInstanceId,
        secrets: [secret],
        ...(kind === 'missing history' ? session : {}),
      }),
    ).rejects.toThrow();
  },
);
it('rejects traversal, credential sources, Git control files, malformed data and collisions', () => {
  const validate = (entries) =>
    validateCheckpoint(
      { version: 1, dispatchId, stageInstanceId, cli: null, cliSessionId: null, entries },
      dispatchId,
    );
  const entry = ['workspace/test', 'file', ''];
  for (const leaf of [
    '..',
    '.',
    '\\etc',
    'a\0b',
    '.env',
    '.npmrc',
    '.git',
    '.aws',
    '.ssh',
    'dir/file',
  ])
    expect(() => validate([['workspace/' + leaf, 'file', '']])).toThrow();
  for (const bad of ['config', 'hooks', 'objects/info/alternates'])
    expect(() =>
      validate([
        ['workspace/.git', 'dir', ''],
        ['workspace/.git/' + bad, 'file', ''],
      ]),
    ).toThrow();
  expect(() => validate([entry, entry])).toThrow();
  expect(() => validate([['workspace/data', 'file', '!?']])).toThrow();
  expect(() => validate([['conversation/history', 'file', 'YWJj']])).toThrow();
});

it('joins concurrent workspace deltas without carrying conversation, reverting siblings or losing deletions', () => {
  const file = (name, value) => [
    'workspace/' + name,
    'file',
    Buffer.from(value).toString('base64'),
  ];
  const snapshot = (...entries) => ({
    version: 1,
    dispatchId: 'a'.repeat(64),
    stageInstanceId: 'stage',
    cli: 'copilot',
    cliSessionId: 'thread',
    entries: [...entries, ['conversation/chat', 'file', 'YQ==']],
  });
  const base = snapshot(file('spec', 'one'), file('old', 'remove'));
  const head = snapshot(file('spec', 'two'), file('old', 'remove'), file('left', 'a'));
  const lane = snapshot(file('spec', 'one'), file('right', 'b'));

  expect(mergeIntentWorkspace({ base, head, lane, dispatchId })).toMatchObject({
    dispatchId,
    cli: null,
    cliSessionId: null,
    entries: [file('left', 'a'), file('right', 'b'), file('spec', 'two')],
  });
  for (const conflict of [
    snapshot(file('spec', 'three')),
    snapshot(),
    snapshot(file('spec', 'one'), file('left', 'c')),
  ])
    expect(() => mergeIntentWorkspace({ base, head, lane: conflict, dispatchId })).toThrow();
});

it('restores controller-owned GitHub snapshots without remotes and retains tracked ignored files', async () => {
  const root = await fresh();
  const multiple = ['team/a', 'team/b'];
  const entries = [['workspace/team', 'dir', '']];
  for (const repo of multiple) {
    entries.push(
      ['workspace/' + repo, 'dir', ''],
      ['workspace/' + repo + '/.gitignore', 'file', Buffer.from('*.log\n').toString('base64')],
      ['workspace/' + repo + '/tracked.log', 'file', 'YQ=='],
    );
  }
  const checkpoint = {
    version: 1,
    dispatchId,
    stageInstanceId,
    cli: null,
    cliSessionId: null,
    entries,
  };
  const { workspaceDir } = await restoreIntentCheckpoint({
    root,
    checkpoint,
    sourceId: dispatchId,
    stageInstanceId,
    repos: multiple,
    hostedGitHub: true,
  });
  for (const repo of multiple) {
    const dir = join(workspaceDir, repo);
    expect(await readdir(dir)).not.toContain('.git');
    await writeFile(join(dir, 'tracked.log'), 'edited');
    await writeFile(join(dir, 'untracked.log'), 'ignored');
    await writeFile(join(dir, 'source'), 'keep');
  }
  await writeFile(join(workspaceDir, 'shared-notes'), 'retain outside repositories');
  const capture = () =>
    captureIntentCheckpoint({
      root,
      dispatchId,
      stageInstanceId,
      github: { repos: multiple, source: checkpoint },
    });
  const result = await capture();
  expect(result.entries.map(([name]) => name)).toContain('workspace/shared-notes');
  for (const repo of multiple) {
    const names = result.entries.map(([name]) => name);
    expect(names).toContain('workspace/' + repo + '/source');
    expect(names).toContain('workspace/' + repo + '/tracked.log');
    expect(names).not.toContain('workspace/' + repo + '/untracked.log');
  }
  await mkdir(join(workspaceDir, multiple[1], '.git'));
  await expect(capture()).rejects.toThrow('Unexpected Git metadata');
});
