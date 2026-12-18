import { libraryProject } from './intent-npm-fixture.js';
import { createIntentWorkspace } from '../../../agentcore/mcp/intent-workspace.js';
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

it('selects pinned profiles per repository and prevents changes to npm metadata', async () => {
  const workspaceDir = await fresh(),
    repo = 'sample/price',
    other = 'sample/plain';
  const run = createIntentWorkspace({
    workspaceDir,
    repos: [
      { url: repo, checks: 'typescript-npm-v1' },
      { url: other, checks: 'typescript-v1' },
    ],
  });
  for (const r of [repo, other]) {
    for (const [path, source] of Object.entries(libraryProject())) {
      const file = join(workspaceDir, r, path);
      await mkdir(join(file, '..'), { recursive: true });
      await writeFile(file, source);
    }
  }
  for (const path of ['package.json', 'package-lock.json']) {
    await expect(run('read_workspace_file', { repo, path })).resolves.toHaveProperty(
      'untrustedText',
    );
    await expect(run('write_workspace_file', { repo, path, content: '{}' })).rejects.toThrow();
    await expect(run('delete_workspace_file', { repo, path })).rejects.toThrow();
  }
  expect(await run('run_workspace_checks', { repo })).toEqual({ status: 'passed', tests: 2 });
  await expect(run('run_workspace_checks', { repo: other })).rejects.toThrow();
});

it('bounds previews to one selected checkout and refuses commands, links and concurrent runs', async () => {
  const workspaceDir = await fresh(),
    repo = 'owner/ui',
    other = 'owner/api';
  const run = createIntentWorkspace({ workspaceDir, repos: [repo, other] });
  const preview = (args) => run('run_workspace_checks', args);
  for (const args of [{}, { repo: 'other' }, { repo, command: 'node' }, { repo, path: 'src' }])
    await expect(preview(args)).rejects.toThrow();
  await run('write_workspace_file', { repo, path: 'src/n.ts', content: 'export const n=12;' });
  await run('write_workspace_file', {
    repo,
    path: 'test/math/n.test.ts',
    content: 'import {n} from "../../src/n.js";export function testNumber(){return n===12;}',
  });
  await run('write_workspace_file', { repo: other, path: 'package.json', content: '{}' });
  const first = preview({ repo });
  await expect(preview({ repo })).rejects.toThrow();
  expect(await first).toEqual({ status: 'passed', tests: 1 });
  const name = join(workspaceDir, repo, 'src/n.ts');
  await link(name, join(workspaceDir, other, 'copy.ts'));
  await expect(preview({ repo })).rejects.toThrow();
  for (let i = 0; i < 3; i++) await expect(preview({ repo: other })).rejects.toThrow();
  await rm(join(workspaceDir, other, 'copy.ts'));
  await expect(preview({ repo })).rejects.toThrow();
});

it('scopes text operations to the selected repository and preserves executable modes', async () => {
  const workspaceDir = await fresh();
  const repo = 'owner/api',
    other = 'owner/ui';
  const run = createIntentWorkspace({ workspaceDir, repos: [repo, other] });
  expect(await run('list_workspace', {})).toEqual({ repositories: [repo, other] });
  const path = 'src/test';
  for (const target of [undefined, 'owner/unknown'])
    await expect(
      run('write_workspace_file', { repo: target, path, content: 'x' }),
    ).rejects.toThrow();
  // The checkpoint depth includes the workspace and both repository components.
  await expect(
    run('write_workspace_file', {
      repo,
      path: 'sub/'.repeat(61) + 'leaf',
      content: 'x',
    }),
  ).rejects.toThrow();
  await run('write_workspace_file', { repo, path, content: '✓' });
  expect(await run('list_workspace', { repo, path: 'src' })).toEqual({
    entries: ['test'],
    nextOffset: null,
  });
  expect(await run('read_workspace_file', { repo, path })).toEqual({ untrustedText: '✓' });
  await expect(run('read_workspace_file', { repo: other, path })).rejects.toThrow();
  await writeFile(join(workspaceDir, repo, 'run'), 'original', { mode: 0o700 });
  await run('write_workspace_file', { repo, path: 'run', content: 'changed' });
  expect((await stat(join(workspaceDir, repo, 'run'))).mode & 0o100).toBeTruthy();
  await run('delete_workspace_file', { repo, path });
  await expect(readFile(join(workspaceDir, repo, path))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('rejects reserved paths, escapes, links, credentials, oversized files and binary data', async () => {
  const root = await fresh();
  const workspaceDir = join(root, 'repo');
  await mkdir(workspaceDir);
  const grant = randomUUID();
  const run = createIntentWorkspace({ workspaceDir, repos, grant });
  await writeFile(join(root, 'outside'), 'untouched');
  await symlink(root, join(workspaceDir, 'linked'));
  await link(join(root, 'outside'), join(workspaceDir, 'hard'));
  await symlink(join(root, 'outside'), join(workspaceDir, 'soft'));
  await mkdir(join(workspaceDir, '.aidlc'));
  await writeFile(join(workspaceDir, '.env'), 'protected');
  expect((await run('list_workspace', {})).entries).not.toContain('.aidlc/');
  expect((await run('list_workspace', {})).entries).not.toContain('.env');
  for (const path of [
    grant,
    '../outside',
    '/absolute',
    'a/../escape',
    'a\\file',
    '.git/HEAD',
    '.AIDLC/mcp.json',
    '.github/workflows/build.yml',
    'src/.env.local',
    'nested/.ssh/key',
    'linked/outside',
    'soft',
    'hard',
  ]) {
    await expect(run('write_workspace_file', { path, content: 'bad' })).rejects.toThrow();
    await expect(run('read_workspace_file', { path })).rejects.toThrow();
    await expect(run('delete_workspace_file', { path })).rejects.toThrow();
  }
  for (const content of [grant, 'a\0b', '€'.repeat(100000), '\ud800'])
    await expect(run('write_workspace_file', { path: 'file', content })).rejects.toThrow();
  for (const data of [Buffer.from([0xff]), Buffer.alloc(262145, 65), Buffer.from(grant)]) {
    await writeFile(join(workspaceDir, 'existing'), data);
    await expect(run('read_workspace_file', { path: 'existing' })).rejects.toThrow();
  }
  expect(await readFile(join(root, 'outside'), 'utf8')).toBe('untouched');
  expect(await readFile(join(workspaceDir, '.env'), 'utf8')).toBe('protected');
});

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
