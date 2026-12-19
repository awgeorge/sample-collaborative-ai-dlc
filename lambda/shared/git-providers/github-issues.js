export const mapIssue = (issue) => ({
  resourceId: String(issue.number),
  resourceUrl: issue.html_url,
  resourceType: 'issue',
  entityType: null,
  entityIconUrl: null,
  title: issue.title,
  body: issue.body ?? null,
  state: issue.state === 'closed' ? 'closed' : 'open',
  labels: Array.isArray(issue.labels)
    ? issue.labels.map((label) => ({ name: label.name, color: label.color }))
    : [],
  author: {
    handle: issue.user?.login || '',
    avatarUrl: issue.user?.avatar_url || '',
  },
  createdAt: issue.created_at,
  updatedAt: issue.updated_at,
});

export const mapIssueDiscussionComment = (comment) => ({
  id: String(comment.id),
  author: {
    handle: comment.user?.login || '',
    avatarUrl: comment.user?.avatar_url || '',
  },
  body: comment.body ?? '',
  createdAt: comment.created_at,
  updatedAt: comment.updated_at,
});
