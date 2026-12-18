import { expect, it, vi } from 'vitest';
import { createGitHubIssues } from '../intent-github-issues.js';
const repo = 'team/app';
const project = { id: 'p', gitRepo: repo };
const binding = {
  projectId: 'p',
  repo,
  installationId: 1,
  repositoryId: 2,
  issueReaderInstallationId: 3,
};
const issue = {
  number: 4,
  title: 'Ticket',
  body: 'Steps',
  html_url: 'https://github.com/team/app/issues/4',
  state: 'open',
  node_id: 'node',
};
const source = {
  bindingId: 'github-issues-2',
  resourceType: 'issue',
  resourceId: '4',
  resourceUrl: issue.html_url,
};
function reader() {
  const fetchImpl = vi.fn();
  const access = vi.fn(async () => ({ fetchImpl }));
  const api = createGitHubIssues({
    bindings: [binding],
    origin: 'https://dashboard.invalid',
    access,
  });
  return { api, fetchImpl, access };
}
it('reads GitHub issue and discussion pages in the project repository only', async () => {
  const { api, fetchImpl, access } = reader();
  expect(api.trackers(project)).toMatchObject([
    { id: source.bindingId, provider: 'github-issues', externalProjectKey: repo },
  ]);
  expect(api.trackers({ ...project, id: 'other' })).toEqual([]);
  fetchImpl.mockResolvedValueOnce(
    Response.json([{ pull_request: {} }, issue], {
      headers: { link: '<https://other.invalid>; rel="next"' },
    }),
  );
  const browse = (id, comments = false) =>
    api.browse(project, source.bindingId, id, comments, new URLSearchParams('q=ticket'));
  expect(await browse()).toMatchObject({
    items: [{ resourceId: '4', title: 'Ticket' }],
    hasNext: true,
  });
  fetchImpl
    .mockResolvedValueOnce(Response.json(issue))
    .mockResolvedValueOnce(Response.json([{ id: 1, body: 'Comment' }]));
  expect(await browse('4', true)).toMatchObject({
    comments: [{ id: '1', body: 'Comment' }],
    nextPage: null,
  });
  expect(access).toHaveBeenCalledWith('p', binding, 'issues:read');
  for (const [url, options] of fetchImpl.mock.calls) {
    expect(url.startsWith('https://api.github.com/repos/team/app/issues')).toBe(true);
    expect(options).toMatchObject({ method: 'GET', redirect: 'error' });
  }
});
it('pins the verified issue and rejects forged, closed, transferred and PR sources', async () => {
  const { api, fetchImpl, access } = reader();
  for (const target of [
    { ...project, id: 'other' },
    { ...project, gitRepo: 'team/other' },
  ])
    await expect(api.pin(target, source)).rejects.toThrow();
  expect(access).not.toHaveBeenCalled();
  for (const patch of [
    { state: 'closed' },
    { pull_request: {} },
    { number: 5 },
    { node_id: null },
    { html_url: 'https://other.invalid' },
  ]) {
    fetchImpl.mockResolvedValueOnce(Response.json({ ...issue, ...patch }));
    await expect(api.pin(project, source)).rejects.toThrow();
  }
  fetchImpl.mockImplementation(async () => Response.json(issue));
  await expect(
    api.pin(project, { ...source, resourceUrl: 'https://other.invalid' }),
  ).rejects.toThrow();
  expect(await api.pin(project, source)).toMatchObject({
    source: { ...source, provider: 'github-issues' },
    hostedIssue: { binding, nodeId: 'node', number: 4 },
  });
});
