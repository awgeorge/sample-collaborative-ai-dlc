import { randomUUID } from 'node:crypto';
import { vi } from 'vitest';

// Use the same local objects as the worker integration. Only GitHub's API
// is simulated, including the expected-old-id check on every deletion.
export function deliveryFixture(github) {
  const { head, git, faults } = github;
  const pulls = [];
  const deleted = [];
  const access = vi.fn(async (project, binding, contents, requests) => {
    const auth = await github.access(project, binding);
    const repo = binding.repo;
    const identity = {
      id: binding.repositoryId,
      full_name: repo,
      node_id: 'node-' + binding.repositoryId,
      default_branch: 'main',
    };
    const fetchImpl = async (url, options) => {
      const { pathname, searchParams, origin } = new URL(url);
      if (origin !== 'https://api.github.com' || options.redirect !== 'error')
        throw new Error('Unsafe request');
      const data = options.body && JSON.parse(options.body);
      if (pathname === '/graphql' && contents === 'write') {
        const { refUpdates, repositoryId } = data.variables.input;
        if (repositoryId !== identity.node_id || !data.query.includes('updateRefs('))
          throw new Error('Bad mutation');
        git(
          repo,
          ['update-ref', '--stdin'],
          refUpdates
            .map(({ name, beforeOid, afterOid, force }) => {
              if (force || afterOid !== '0'.repeat(40) || !name.startsWith('refs/heads/aidlc/'))
                throw new Error('Unsafe delete');
              return 'delete ' + name + ' ' + beforeOid + '\n';
            })
            .join(''),
        );
        deleted.push(repo);
        if (faults.lostDelete === repo) throw new Error('lost');
        return Response.json({ data: { updateRefs: { clientMutationId: null } } });
      }
      if (!pathname.startsWith('/repos/' + repo)) throw new Error('Wrong repository');
      const path = pathname.slice(('/repos/' + repo).length);
      if (path.startsWith('/git/')) return auth.fetchImpl(url, options);
      if (path === '') return Response.json(identity);
      if (path.startsWith('/branches/')) {
        const name = path.slice('/branches/'.length);
        return Response.json({
          name,
          protected: name === faults.protected,
          commit: { sha: head(repo, name) },
        });
      }
      if (path.startsWith('/compare/')) {
        const [from, to] = path.slice('/compare/'.length).split('...');
        const common = git(repo, ['merge-base', from, to]);
        return Response.json({
          base_commit: { sha: from },
          merge_base_commit: { sha: common },
          status: common === from ? 'ahead' : 'diverged',
        });
      }
      const local = pulls.filter((p) => p.base.repo.full_name === repo);
      if (path === '/pulls' && options.method === 'POST' && requests === 'write') {
        const pull = {
          number: local.length + 1,
          body: data.body,
          draft: data.draft,
          state: 'open',
          merged: false,
          head: { ref: data.head, sha: head(repo, data.head), repo: identity },
          base: { ref: data.base, repo: identity },
        };
        pulls.push(pull);
        if (faults.lostCreate === repo) throw new Error('lost');
        return Response.json(pull, { status: 201 });
      }
      if (path === '/pulls') {
        const filtered = local.filter(
          (p) =>
            (!searchParams.has('head') ||
              searchParams.get('head') === repo.split('/')[0] + ':' + p.head.ref) &&
            (!searchParams.has('base') || searchParams.get('base') === p.base.ref) &&
            (searchParams.get('state') === 'all' || p.state === 'open'),
        );
        return Response.json(filtered);
      }
      if (path.startsWith('/pulls/'))
        return Response.json(local.find((p) => path === '/pulls/' + p.number));
      throw new Error('Unexpected request');
    };
    return { fetchImpl, token: randomUUID() };
  });
  function merge(pull, squash = false) {
    const repo = pull.base.repo.full_name;
    const base = head(repo, 'main');
    const tree = git(repo, ['rev-parse', pull.head.sha + '^{tree}']);
    const sha = git(repo, [
      'commit-tree',
      tree,
      '-p',
      base,
      ...(squash ? [] : ['-p', pull.head.sha]),
      '-m',
      'merge',
    ]);
    Object.assign(pull, { state: 'closed', merged: true, merge_commit_sha: sha });
    git(repo, ['update-ref', 'refs/heads/main', sha]);
  }
  return { access, pulls, merge, deleted };
}
