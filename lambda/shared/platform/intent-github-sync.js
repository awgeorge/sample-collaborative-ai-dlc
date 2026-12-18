import { withDeliveryMarker } from '../delivery-marker.js';
import {
  createdComment,
  mergedComment,
  hasMergedDeliveryComment,
} from '../tracker-delivery-comments.js';
import { githubRepository, verifyGitHub as check } from './intent-github-http.js';
import { verifyIssue } from './intent-github-issues.js';

async function commented(request, path, body) {
  // Never retry a POST from a partial discussion. Rebuild each URL against
  // the pinned repository rather than following provider-supplied links.
  for (let page = 1; page <= 10; page++) {
    const { items, more } = await request(path + '?per_page=50&page=' + page, {
      list: true,
      limit: 8 * 1024 * 1024,
    });
    if (hasMergedDeliveryComment(items, body)) return true;
    if (!more) return false;
  }
  throw new Error('Incomplete GitHub discussion');
}

export async function syncGitHubIssue(access, { pin, scope, repositories, tracker }, beforeWrite) {
  const { binding, number, nodeId, origin } = pin;
  const merged = tracker.state === 'PR_MERGED';
  check(
    binding.projectId === scope.projectId &&
      Number.isSafeInteger(number) &&
      number > 0 &&
      nodeId &&
      tracker.marker &&
      (merged || tracker.state === 'PR_CREATED'),
  );
  const changed = repositories.filter((row) => row.status !== 'no_change');
  check(
    changed.length &&
      changed.every(
        (row) => row.status === 'succeeded' && row.pr && (!merged || row.prState === 'merged'),
      ),
  );
  // Never quote the imported issue, draft title, prompt or model output
  // in a comment visible to repository collaborators.
  const sync = {
    projectId: scope.projectId,
    intentId: scope.intentId,
    pullRequests: changed.map((row) => row.pr),
  };
  const message = merged
    ? mergedComment(sync, 'All delivery pull requests have merged.')
    : createdComment(sync, origin);
  const body = withDeliveryMarker(message, tracker.marker);
  const { request } = githubRepository(
    binding,
    await access(scope.projectId, binding, 'issues:write'),
  );
  const path = '/issues/' + number;
  const load = async () => verifyIssue(binding, await request(path), number, nodeId);
  await load();
  if (!(await commented(request, path + '/comments', body))) {
    await beforeWrite();
    const saved = await request(path + '/comments', { body: { body } });
    check(saved.id && hasMergedDeliveryComment([saved], body));
  }
  if (!merged) return;
  // A PATCH can succeed before its acknowledgement is lost. Never change
  // the disposition of an issue already closed by its owner.
  if ((await load()).state === 'closed') return;
  await beforeWrite();
  const closed = await request(path, {
    method: 'PATCH',
    body: { state: 'closed', state_reason: 'completed' },
  });
  check(verifyIssue(binding, closed, number, nodeId).state === 'closed');
}
