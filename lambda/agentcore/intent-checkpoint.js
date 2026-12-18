import { readCheckpointFile } from './checkpoint-file.js';
import { constants } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { lstat, open, opendir, mkdir, writeFile, realpath, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import {
  checkpointEntries,
  checkpointLimit,
  validateCheckpoint,
  validateEntry,
} from '../shared/platform/intent-checkpoint.js';
import { RUNTIME_EXCLUDES, ensureRuntimeExcludes } from './git-engine.js';
import { repoTargetDirs } from './repo-paths.js';
import { buildCloneUrl } from '../shared/git-providers.js';

const runGit = promisify(execFile);

// Only newly created files are subject to .gitignore. Use an empty index
// outside the workspace, with no remote, hooks or ambient credentials.
async function filterHostedFiles(root, repos, source, entries) {
  const keep = new Set(source.entries.map(([name]) => name));
  const workspaceDir = path.join(root, 'workspace');
  const targets = repoTargetDirs({ repos, workspaceDir });
  const prefixes = targets.map(({ targetDir }) => path.relative(root, targetDir) + '/');
  const privateDir = await mkdtemp(path.join(root, 'index-'));
  try {
    const options = {
      env: {
        PATH: '/usr/bin:/bin',
        HOME: privateDir,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
      },
      timeout: 15000,
      maxBuffer: checkpointLimit,
    };
    await runGit('git', ['init', '--template=', '--bare', privateDir], options);
    for (const { targetDir } of targets) {
      const { stdout } = await runGit(
        'git',
        [
          '--git-dir=' + privateDir,
          '--work-tree=' + targetDir,
          'ls-files',
          '-z',
          '--others',
          '--exclude-standard',
        ],
        { ...options, cwd: targetDir },
      );
      for (const file of stdout.split('\0')) {
        if (file) keep.add(path.relative(root, path.join(targetDir, file)));
      }
    }
  } finally {
    await rm(privateDir, { recursive: true, force: true });
  }
  return entries.filter(
    ([name, kind]) =>
      kind === 'dir' || keep.has(name) || !prefixes.some((prefix) => name.startsWith(prefix)),
  );
}

// Only preserve object data and checkout state. Rebuild remotes from the
// pinned repositories. Never copy hooks, helper configuration or reflogs.
function ignored(name) {
  if (
    name.startsWith('workspace/') &&
    RUNTIME_EXCLUDES.some((pattern) => name.split('/').at(-1) === pattern.replace(/\/$/, ''))
  )
    return true;
  return /\/\.git\/(config|hooks|logs|info|description|FETCH_HEAD|ORIG_HEAD|COMMIT_EDITMSG|objects\/info)$/.test(
    name,
  );
}

// Capture only after the stage process and its tools have exited. On Linux
// hold each directory open and descend through its fd to avoid link swaps.
export async function captureIntentCheckpoint({
  root,
  dispatchId,
  stageInstanceId,
  cli,
  cliSessionId,
  secrets,
  github,
}) {
  const entries = [];
  let remaining = checkpointLimit;
  async function visit(name) {
    const directory = await open(
      name.full,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY,
    );
    try {
      const parent = process.platform === 'linux' ? '/proc/self/fd/' + directory.fd : name.full;
      const dir = await opendir(parent, { encoding: 'buffer' });
      for await (const item of dir) {
        const leaf = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(item.name);
        const relative = name.relative + '/' + leaf;
        if (github && leaf.toLowerCase() === '.git') throw new Error('Unexpected Git metadata');
        if (ignored(relative)) continue;
        const full = path.join(parent, leaf);
        const stat = await lstat(full);
        const kind = stat.isDirectory() ? 'dir' : stat.mode & 0o111 ? 'exec' : 'file';
        validateEntry(relative, kind);
        remaining -= Buffer.byteLength(relative) + 20;
        if (entries.length >= checkpointEntries || remaining < 0)
          throw new Error('Workspace checkpoint limit exceeded');
        if (kind === 'dir') {
          entries.push([relative, kind, '']);
          await visit({ full, relative });
          continue;
        }
        const data = (await readCheckpointFile(full, remaining * 0.75, stat)).toString('base64');
        remaining -= data.length;
        entries.push([relative, kind, data]);
      }
    } finally {
      await directory.close();
    }
  }
  for (const relative of ['workspace', 'conversation'])
    await visit({ full: path.join(root, relative), relative });
  const checkpoint = {
    version: 1,
    dispatchId,
    stageInstanceId,
    cli: cliSessionId ? cli : null,
    cliSessionId: cliSessionId ?? null,
    entries: github ? await filterHostedFiles(root, github.repos, github.source, entries) : entries,
  };
  return validateCheckpoint(checkpoint, dispatchId, secrets);
}

// The caller owns a fresh private directory, never an existing checkout.
export async function restoreIntentCheckpoint({
  root,
  checkpoint,
  sourceId,
  resume,
  stageInstanceId,
  repos = [],
  repoProviders,
  gitProvider,
  hostedGitHub = false,
}) {
  if (checkpoint) validateCheckpoint(checkpoint, sourceId);
  if (
    Boolean(checkpoint) !== Boolean(sourceId) ||
    (hostedGitHub && (!checkpoint || !repos.length)) ||
    (resume && (!checkpoint?.cliSessionId || checkpoint.stageInstanceId !== stageInstanceId))
  )
    throw new Error('Missing intent conversation');
  const base = await realpath(root);
  const workspaceDir = path.join(base, 'workspace');
  const conversationDir = path.join(base, 'conversation');
  await mkdir(workspaceDir, { mode: 0o700 });
  await mkdir(conversationDir, { mode: 0o700 });
  const options = { workspaceDir, conversationDir };
  if (!checkpoint) return options;
  const gitDirs = new Set();
  for (const [name, kind, data] of checkpoint.entries) {
    if (!resume && name.startsWith('conversation/')) continue;
    const target = path.join(base, name);
    if (kind === 'dir') {
      await mkdir(target, { mode: 0o700 });
      if (name.endsWith('/.git')) gitDirs.add(target);
    } else
      await writeFile(target, Buffer.from(data, 'base64'), {
        flag: 'wx',
        mode: kind === 'exec' ? 0o700 : 0o600,
      });
  }
  for (const { repo, url, targetDir } of repoTargetDirs({ repos, workspaceDir })) {
    if (hostedGitHub) {
      if (!(await lstat(targetDir)).isDirectory()) throw new Error('Missing hosted repository');
      continue;
    }
    const git = path.join(targetDir, '.git');
    if (!gitDirs.delete(git)) throw new Error('Missing checkpoint repository');
    const remote = new URL(
      buildCloneUrl(repo?.provider || repoProviders?.[url] || gitProvider || 'github', url, ''),
    );
    if (
      remote.protocol !== 'https:' ||
      remote.username ||
      remote.password ||
      remote.search ||
      remote.hash
    )
      throw new Error('Unsupported checkpoint remote');
    await writeFile(
      path.join(git, 'config'),
      '[remote "origin"]\n\turl = ' +
        remote.href +
        '\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n',
      { flag: 'wx', mode: 0o600 },
    );
    await ensureRuntimeExcludes({ dir: targetDir });
  }
  if (gitDirs.size) throw new Error('Unexpected checkpoint repository');
  return {
    ...options,
    ...(resume ? { cli: checkpoint.cli, cliSessionId: checkpoint.cliSessionId } : {}),
  };
}
