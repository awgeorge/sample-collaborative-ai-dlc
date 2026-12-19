import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { vi } from 'vitest';

// Exercise Git's actual object encoding, ancestry and refs. Only the HTTP
// boundary is simulated. The fixtures have no remotes or inherited config.
export async function githubFixture(
  projectId,
  names = ['sample/app', 'sample/library'],
  sourceFiles,
) {
  const dir = await mkdtemp(join(tmpdir(), 'hosted-git-'));
  const cleanup = () => rm(dir, { recursive: true, force: true });
  const bindings = names.map((repo, i) => ({
    projectId,
    repo,
    repositoryId: i + 1,
    installationId: 2,
    baseBranch: 'main',
  }));
  const env = {
    PATH: process.env.PATH,
    HOME: dir,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_COMMITTER_NAME: 'Test',
    GIT_AUTHOR_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.invalid',
    GIT_AUTHOR_EMAIL: 'test@example.invalid',
  };
  function git(repo, args, input) {
    const index = names.indexOf(repo);
    if (index < 0) throw new Error('Unexpected repository');
    return execFileSync('git', ['--git-dir=' + join(dir, String(index)), ...args], {
      input,
      env,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
    }).trimEnd();
  }
  function tree(repo, files) {
    git(repo, ['read-tree', '--empty']);
    for (const { path, mode, sha } of files)
      git(repo, ['update-index', '--add', '--cacheinfo', mode, sha, path]);
    return git(repo, ['write-tree']);
  }
  const head = (repo, branch) =>
    git(repo, ['for-each-ref', '--format=%(objectname)', 'refs/heads/' + branch]) || null;
  for (const repo of names) {
    git(repo, ['init', '--bare', '--initial-branch=main', '--object-format=sha1']);
    const files = sourceFiles
      ? Object.entries(sourceFiles).map(([path, source]) => ({
          path,
          mode: '100644',
          sha: git(repo, ['hash-object', '-w', '--stdin'], source),
        }))
      : ['readme', 'dir/run', 'dir.txt'].map((path, i) => ({
          path,
          mode: i === 1 ? '100755' : '100644',
          sha: git(repo, ['hash-object', '-w', '--stdin'], repo + ' ' + path),
        }));
    const initial = git(repo, ['commit-tree', tree(repo, files), '-m', 'seed']);
    git(repo, ['update-ref', 'refs/heads/main', initial]);
  }
  const writes = [];
  const faults = {};
  const fetchImpl = vi.fn(async (url, { method, body, redirect }) => {
    const parsed = new URL(url);
    if (redirect !== 'error' || parsed.origin !== 'https://api.github.com')
      throw new Error('Unsafe request');
    const [, repo, path] = /^\/repos\/([^/]+\/[^/]+)\/git\/(.+)$/.exec(parsed.pathname);
    const data = body && JSON.parse(body);
    const ok = (value) => Response.json(value, { status: method === 'POST' ? 201 : 200 });
    if (path.startsWith('ref/heads/')) {
      const branch = path.slice('ref/heads/'.length);
      const sha = head(repo, branch);
      return sha
        ? ok({ ref: 'refs/heads/' + branch, object: { type: 'commit', sha } })
        : new Response(null, { status: 404 });
    }
    const [kind, id] = path.split('/');
    if (method === 'GET') {
      if (kind === 'commits')
        return ok({ sha: id, tree: { sha: git(repo, ['rev-parse', id + '^{tree}']) } });
      if (kind === 'trees') {
        const rows = git(repo, ['ls-tree', '-lr', id])
          .split('\n')
          .map((line) => {
            const [mode, type, sha, size, name] = line.split(/\s+/);
            return { mode, type, sha, size: Number(size), path: name };
          });
        return ok({ sha: id, tree: rows, truncated: Boolean(faults.truncated) });
      }
      if (kind === 'blobs') {
        const content = Buffer.from(
          faults.corrupt ? 'wrong' : git(repo, ['cat-file', 'blob', id]),
        ).toString('base64');
        return ok({ sha: id, encoding: 'base64', content });
      }
    }
    if (kind === 'blobs')
      return ok({
        sha: git(repo, ['hash-object', '-w', '--stdin'], Buffer.from(data.content, 'base64')),
      });
    if (kind === 'trees') return ok({ sha: tree(repo, data.tree) });
    if (kind === 'commits') {
      const sha = git(repo, [
        'commit-tree',
        data.tree,
        ...data.parents.flatMap((p) => ['-p', p]),
        '-m',
        data.message,
      ]);
      return ok({ sha, tree: { sha: data.tree }, parents: data.parents.map((p) => ({ sha: p })) });
    }
    if (kind === 'refs') {
      const ref = data.ref ?? path;
      if (!ref.startsWith('refs/heads/aidlc/') || data.force === true)
        throw new Error('Unsafe ref');
      if (faults.offline === repo) return new Response(null, { status: 503 });
      const old = head(repo, ref.slice('refs/heads/'.length));
      if (method === 'PATCH' && old) git(repo, ['merge-base', '--is-ancestor', old, data.sha]);
      else if (method !== 'POST' || old) throw new Error('Unexpected update');
      git(repo, ['update-ref', ref, data.sha, old ?? '0'.repeat(40)]);
      writes.push({ repo, ref, sha: data.sha });
      if (faults.lost === repo && !ref.includes('--s')) {
        delete faults.lost;
        throw new Error('Lost response');
      }
      return ok({ ref, object: { sha: data.sha } });
    }
    throw new Error('Unknown operation');
  });
  const access = async (project, binding) => {
    if (project !== projectId || !names.includes(binding.repo)) throw new Error('Unexpected grant');
    return { fetchImpl, token: randomUUID() };
  };
  return { access, git, head, bindings, fetchImpl, cleanup, faults, writes };
}
