import { constants } from 'node:fs';
import { lstat, open, opendir, mkdir, writeFile, realpath } from 'node:fs/promises';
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
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > remaining * 0.75)
          throw new Error('Unsupported workspace entry');
        const handle = await open(
          full,
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        );
        try {
          const opened = await handle.stat();
          if (
            !opened.isFile() ||
            opened.nlink !== 1 ||
            stat.ino !== opened.ino ||
            stat.dev !== opened.dev ||
            stat.size !== opened.size
          )
            throw new Error('Workspace entry changed');
          const bytes = Buffer.alloc(stat.size + 1);
          let size = 0;
          while (size < bytes.length) {
            const { bytesRead } = await handle.read(bytes, size, bytes.length - size);
            if (!bytesRead) break;
            size += bytesRead;
          }
          if (size !== stat.size) throw new Error('Workspace entry changed');
          const data = bytes.subarray(0, size).toString('base64');
          remaining -= data.length;
          entries.push([relative, kind, data]);
        } finally {
          await handle.close();
        }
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
    entries,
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
}) {
  if (checkpoint) validateCheckpoint(checkpoint, sourceId);
  if (
    Boolean(checkpoint) !== Boolean(sourceId) ||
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
