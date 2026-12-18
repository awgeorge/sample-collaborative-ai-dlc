import { mapIssue, mapIssueDiscussionComment } from '../git-providers/github-issues.js';
import { PlatformError, requireFields } from './contracts.js';
import { githubRepository, verifyGitHub } from './intent-github-http.js';
import { requireGitHubBinding } from './intent-github.js';
import { readIssueAttachments } from './intent-github-attachments.js';
import { projectRepositories } from './project-input.js';

const unavailable = () =>
  new PlatformError(
    'GITHUB_ISSUE_UNAVAILABLE',
    'Could not verify the GitHub issue or repository.',
    409,
  );
const trackerId = (binding) => 'github-issues-' + binding.repositoryId;
const issueUrl = (binding, number) => 'https://github.com/' + binding.repo + '/issues/' + number;
const numberFor = (value) => {
  if (
    typeof value !== 'string' ||
    !/^[1-9]\d*$/.test(value) ||
    !Number.isSafeInteger(Number(value))
  )
    throw unavailable();
  return Number(value);
};

// Issues and PRs share GitHub's numeric namespace. Recheck identity on
// import and again on the controller before writing to the pinned issue.
export function verifyIssue(binding, issue, number, nodeId) {
  verifyGitHub(
    issue.number === number &&
      !issue.pull_request &&
      issue.html_url === issueUrl(binding, number) &&
      ['open', 'closed'].includes(issue.state) &&
      typeof issue.node_id === 'string' &&
      issue.node_id.length > 0 &&
      (!nodeId || issue.node_id === nodeId),
  );
  return issue;
}

export function createGitHubIssues({ bindings, access, origin }) {
  if (!access) return;
  if (!origin || new URL(origin).protocol !== 'https:' || new URL(origin).origin !== origin)
    throw unavailable();

  function approved(project) {
    const repos = projectRepositories(project);
    return bindings.filter(
      (b) =>
        b.projectId === project.id &&
        b.issueReaderInstallationId &&
        repos.some((r) => r.provider === 'github' && r.url === b.repo),
    );
  }
  function trackers(project) {
    return approved(project).map((binding) => ({
      id: trackerId(binding),
      provider: 'github-issues',
      instance: null,
      externalProjectKey: binding.repo,
      displayName: binding.repo,
      createdAt: null,
      createdBy: null,
      status: 'active',
      managed: true,
    }));
  }
  async function read(project, id, operation) {
    const binding = approved(project).find((b) => trackerId(b) === id);
    if (!binding) throw unavailable();
    try {
      const credentials = await access(project.id, binding, 'issues:read');
      const { request } = githubRepository(binding, credentials);
      return await operation(binding, request, credentials);
    } catch {
      throw unavailable();
    }
  }
  async function load(binding, request, number) {
    return verifyIssue(binding, await request('/issues/' + number), number);
  }
  function browse(project, id, resourceId, comments, params) {
    const page = numberFor(params.get('page') ?? '1');
    const perPage = Math.min(50, numberFor(params.get('perPage') ?? '30'));
    const state = params.get('state') ?? 'open';
    const query = (params.get('q') ?? '').trim().toLowerCase();
    if (!['all', 'open', 'closed'].includes(state) || query.length > 256) throw unavailable();
    const number = resourceId && numberFor(resourceId);
    return read(project, id, async (binding, request) => {
      if (number) {
        const issue = await load(binding, request, number);
        if (!comments) return mapIssue(issue);
        const { items, more } = await request(
          '/issues/' + number + '/comments?per_page=50&page=' + page,
          { list: true, limit: 8 * 1024 * 1024 },
        );
        return { comments: items.map(mapIssueDiscussionComment), nextPage: more ? page + 1 : null };
      }
      // Filter within repository pages. Never pass user search qualifiers
      // through to GitHub's global search endpoint.
      const search = new URLSearchParams({ state, page: String(page), per_page: String(perPage) });
      const { items, more } = await request('/issues?' + search, {
        list: true,
        limit: 8 * 1024 * 1024,
      });
      const issues = items
        .filter((item) => !item.pull_request)
        .map((item) => mapIssue(verifyIssue(binding, item, numberFor(String(item.number)))))
        .filter(
          (item) =>
            !query ||
            '#' + item.resourceId === query ||
            item.resourceId === query ||
            (item.title + ' ' + (item.body ?? '')).toLowerCase().includes(query),
        );
      return { items: issues, page, perPage, hasNext: more, hasPrev: page > 1, totalCount: null };
    });
  }
  function pin(project, source) {
    requireFields(source, ['bindingId', 'resourceType', 'resourceId', 'resourceUrl']);
    const number = numberFor(source.resourceId);
    return read(project, source.bindingId, async (binding, request) => {
      const issue = await load(binding, request, number);
      if (
        source.resourceType !== 'issue' ||
        issue.state !== 'open' ||
        (source.resourceUrl != null && source.resourceUrl !== issue.html_url)
      )
        throw unavailable();
      return {
        source: {
          bindingId: trackerId(binding),
          provider: 'github-issues',
          instance: null,
          resourceType: 'issue',
          resourceId: String(number),
          resourceUrl: issue.html_url,
        },
        hostedIssue: { binding, number, nodeId: issue.node_id, origin },
      };
    });
  }
  function attachments(project, { binding, number, nodeId }, id) {
    requireGitHubBinding(approved(project), project.id, binding, true);
    numberFor(String(number));
    if (!nodeId) throw unavailable();
    return read(project, trackerId(binding), async (repo, request, credentials) => {
      const issue = verifyIssue(
        repo,
        await request('/issues/' + number, { rendered: Boolean(id) }),
        number,
        nodeId,
      );
      if (issue.state !== 'open') throw unavailable();
      return readIssueAttachments({ repo: repo.repo, issue, request, credentials, id });
    });
  }
  return { trackers, browse, pin, attachments };
}
