import { azureRepoUrl } from './git-providers/azure-devops-repo.js';
import { parseGitlabRepo } from './gitlab-instance.js';
import { parseGithubRepo } from './github-instance.js';
import { buildIntentUrl } from './intent-url.js';

const CREATED_PHRASE = 'AI-DLC completed the workflow for this issue.';
const CREATED_TASK_PHRASE = 'AI-DLC completed the workflow for this task.';
const CREATED_WORK_ITEM_PHRASE = 'AI-DLC completed the workflow for this work item.';
const MERGED_PHRASE = 'AI-DLC merged all delivery pull requests';
const MERGED_MR_PHRASE = 'AI-DLC merged all delivery merge requests';
const MAX_TRACKER_WRITE_ATTEMPTS = 10;
const intentUrlFor = (applicationUrl, sync) =>
  buildIntentUrl({
    applicationUrl,
    projectId: sync.projectId,
    intentId: sync.intentId,
  });

const intentLabel = (sync) => sync.intentTitle || sync.intentId;

const createdPhraseFor = (sync) => {
  if (sync.source?.provider === 'azure-boards') return CREATED_WORK_ITEM_PHRASE;
  return sync.source?.provider === 'jira-cloud' ? CREATED_TASK_PHRASE : CREATED_PHRASE;
};

const trackerIssueLabel = (sync) => {
  const resourceId = String(sync.source?.resourceId || '').replace(/^#/, '');
  const label = sync.source?.provider === 'azure-boards' ? 'Work item' : 'Issue';
  return resourceId ? `${label} #${resourceId}` : label;
};

const commentSummary = (sync, summary) =>
  sync.source?.provider === 'azure-boards' ? `${summary} for ${trackerIssueLabel(sync)}` : summary;

const branchUrlFor = (pr, fallbackBranch) => {
  const branch = pr.branch || fallbackBranch;
  if (!branch || !pr.prUrl || !pr.repoId) return null;
  try {
    if (pr.provider === 'azure-devops') {
      const url = new URL(azureRepoUrl(pr.repoId));
      url.searchParams.set('version', `GB${branch}`);
      return url.toString();
    }
    const url = new URL(pr.prUrl);
    const encodedBranch = branch.split('/').map(encodeURIComponent).join('/');
    if (pr.provider === 'github') {
      url.pathname = `/${parseGithubRepo(pr.repoId).path}/tree/${encodedBranch}`;
    } else if (pr.provider === 'gitlab') {
      url.pathname = `/${parseGitlabRepo(pr.repoId).path}/-/tree/${encodedBranch}`;
    } else if (pr.provider === 'bitbucket') {
      url.pathname = `/${pr.repoId}/branch/${encodedBranch}`;
    } else {
      return null;
    }
    url.search = '';
    url.hash = '';
    return url.toString();
  } catch {
    return null;
  }
};

const branchLink = (pr, fallbackBranch) => {
  const branch = pr.branch || fallbackBranch;
  if (!branch) return null;
  const url = branchUrlFor(pr, fallbackBranch);
  return url ? `[\`${branch}\`](${url})` : `\`${branch}\``;
};

const branchLines = (sync) => {
  const rows = sync.pullRequests
    .map((pr) => ({ pr, link: branchLink(pr, sync.branch) }))
    .filter((row) => row.link);
  if (rows.length === 0) return [];
  if (rows.length === 1) return [`- Branch: ${rows[0].link}`];
  return ['- Branches:', ...rows.map(({ pr, link }) => `  - \`${pr.repoId}\`: ${link}`)];
};

const pullRequestLines = (pullRequests) =>
  pullRequests.map((pr) => `  - \`${pr.repoId}\`: ${pr.prUrl}`);

const mergedPullRequestLines = (pullRequests) =>
  pullRequests.map((pr) => {
    const prefix = pr.provider === 'gitlab' ? '!' : '#';
    return `- \`${pr.repoId}\`: [${prefix}${pr.prNumber}](${pr.prUrl})`;
  });

const mergedPhraseFor = (sync) =>
  sync.pullRequests[0]?.provider === 'gitlab' ? MERGED_MR_PHRASE : MERGED_PHRASE;

const createdComment = (sync, applicationUrl) => {
  const lines = [
    createdPhraseFor(sync),
    '',
    `- Intent: [${intentLabel(sync)}](${intentUrlFor(applicationUrl, sync)})`,
  ];
  if (sync.workflowId) {
    const version = sync.workflowVersion == null ? '' : `@${sync.workflowVersion}`;
    const scope = sync.scope ? ` (\`${sync.scope}\`)` : '';
    lines.push(`- Workflow: \`${sync.workflowId}${version}\`${scope}`);
  }
  lines.push(...branchLines(sync));
  lines.push('- Pull requests:', ...pullRequestLines(sync.pullRequests));
  return lines.join('\n');
};

const mergedComment = (sync, phrase = mergedPhraseFor(sync)) =>
  [phrase, '', ...mergedPullRequestLines(sync.pullRequests)].join('\n');

const hasDeliveryComment = (comments, phrase, intentUrl) =>
  comments.some((comment) => {
    const body = String(comment?.body || '');
    return body.includes(phrase) && body.includes(intentUrl);
  });

const normalizeCommentBody = (body) =>
  String(body || '')
    .replace(/\r\n/g, '\n')
    .replace(/\n{2,}/g, '\n\n')
    .trim();

const hasMergedDeliveryComment = (comments, body) => {
  const expected = normalizeCommentBody(body);
  return comments.some((comment) => normalizeCommentBody(comment?.body) === expected);
};

export {
  CREATED_PHRASE,
  CREATED_TASK_PHRASE,
  MERGED_PHRASE,
  MERGED_MR_PHRASE,
  MAX_TRACKER_WRITE_ATTEMPTS,
  intentUrlFor,
  createdPhraseFor,
  trackerIssueLabel,
  commentSummary,
  branchUrlFor,
  mergedPhraseFor,
  createdComment,
  mergedComment,
  hasDeliveryComment,
  hasMergedDeliveryComment,
};
