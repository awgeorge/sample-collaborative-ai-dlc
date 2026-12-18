import { vi } from 'vitest';

export function issueFixture(binding) {
  const issue = {
    number: 7,
    node_id: 'node-7',
    state: 'open',
    title: 'Issue',
    html_url: 'https://github.com/' + binding.repo + '/issues/7',
  };
  const comments = [],
    writes = [],
    faults = {};
  const fetchImpl = vi.fn(async (url, { method, body, redirect }) => {
    const { origin, pathname, searchParams } = new URL(url);
    if (origin !== 'https://api.github.com' || redirect !== 'error')
      throw new Error('Unexpected endpoint');
    const path = '/repos/' + binding.repo + '/issues/7';
    if (faults.forbidden) return new Response(null, { status: 403 });
    if (pathname === path && method === 'GET') return Response.json(issue);
    if (pathname === path + '/comments' && method === 'GET') {
      if (faults.paged && searchParams.get('page') === '1')
        return Response.json([{ id: 99, body: 'other' }], {
          headers: { Link: '<https://other.invalid>; rel="next"' },
        });
      return Response.json(comments);
    }
    if (pathname === path + '/comments' && method === 'POST') {
      const comment = { id: comments.length + 1, body: JSON.parse(body).body };
      comments.push(comment);
      writes.push('comment');
      faults.afterComment?.();
      if (faults.lostComment) throw new Error('private lost write');
      return Response.json(comment, { status: 201 });
    }
    if (pathname === path && method === 'PATCH' && JSON.parse(body).state === 'closed') {
      issue.state = 'closed';
      writes.push('close');
      if (faults.lostClose) throw new Error('lost close');
      return Response.json(issue);
    }
    throw new Error('Unexpected issue operation');
  });
  const access = vi.fn(async (project, b, grant) => {
    if (
      b.repositoryId !== binding.repositoryId ||
      project !== binding.projectId ||
      !['issues:read', 'issues:write'].includes(grant)
    )
      throw new Error('Unexpected grant');
    return { fetchImpl };
  });
  return { issue, comments, writes, faults, access };
}
