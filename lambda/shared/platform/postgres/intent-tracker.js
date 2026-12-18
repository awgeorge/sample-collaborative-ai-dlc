import { newDeliveryMarker } from '../../delivery-marker.js';
import { MAX_TRACKER_WRITE_ATTEMPTS } from '../../tracker-delivery-comments.js';
import { buildEventRow } from '../../v2-process-keys.js';
import { conditionalFailure } from '../contracts.js';
import { GitHubRequestError } from '../intent-github-http.js';
import { authorizeGitHub } from './intent-github.js';

// Called only at the end of a full repository pass. Use the same private
// delivery lease so a rewind also fences the originating issue.
export function queueIssue(record, now) {
  if (record.status !== 'succeeded') return;
  const tracker = (record.tracker ??= {
    state: 'PR_CREATED',
    attempts: 0,
    marker: newDeliveryMarker(),
  });
  if (tracker.state === 'WAITING_FOR_MERGE' && record.phase === 'cleanup') {
    tracker.state = 'PR_MERGED';
    tracker.marker = newDeliveryMarker();
  }
  if (
    tracker.state === 'PR_CREATED' ||
    (tracker.state === 'PR_MERGED' && record.phase === 'cleanup')
  ) {
    tracker.due = true;
    record.availableAt = now;
  }
}

export async function reconcileIssue({ ticket, owned, provider, put, clock, ids }) {
  const guarded = (writing = false) =>
    owned(ticket, async (context) => {
      const { db, record, run } = context;
      await authorizeGitHub(context);
      const { scope, repositories, tracker } = record;
      if (
        !tracker.due ||
        tracker.marker !== ticket.tracker.marker ||
        !run.plan.githubIssue ||
        (tracker.state === 'PR_MERGED' && record.phase !== 'cleanup')
      )
        throw conditionalFailure();
      if (writing) {
        record.availableAt = new Date(Date.parse(clock()) + 180000).toISOString();
        await put(db, record);
      }
      return { pin: run.plan.githubIssue, bindings: run.plan.github, scope, repositories, tracker };
    });
  let failure;
  try {
    await provider.syncIssue(await guarded(), () => guarded(true));
  } catch (error) {
    failure =
      error instanceof GitHubRequestError && [401, 403, 404, 410].includes(error.status)
        ? 'ISSUE_ACCESS_DENIED'
        : 'ISSUE_SYNC_FAILED';
  }
  return owned(ticket, async ({ db, record }) => {
    const now = clock();
    const tracker = record.tracker;
    record.lease = null;
    record.updatedAt = now;
    tracker.due = false;
    const merged = tracker.state === 'PR_MERGED';
    let type, summary;
    if (failure) {
      tracker.attempts++;
      tracker.lastError = failure;
      if (failure === 'ISSUE_ACCESS_DENIED' || tracker.attempts >= MAX_TRACKER_WRITE_ATTEMPTS) {
        tracker.state = 'BLOCKED';
        type = 'blocked';
        summary = 'GitHub issue synchronization stopped. Check the issue and App permissions.';
      } else {
        type = 'failed';
        summary = 'GitHub issue synchronization will retry after checking delivery again.';
      }
    } else {
      tracker.state = merged ? 'COMPLETED' : 'WAITING_FOR_MERGE';
      tracker.attempts = 0;
      delete tracker.lastError;
      type = merged ? 'closed' : 'commented';
      summary = merged
        ? 'Confirmed the merge comment and closed GitHub issue.'
        : 'Confirmed the delivery comment on the GitHub issue.';
    }
    if (record.phase === 'cleanup' && type !== 'failed') {
      record.availableAt = now;
      if (!failure && !merged) queueIssue(record, now);
    } else {
      // Reverify every PR before retrying a merge or closure. The retry
      // budget limits delays to cleanup even if the tracker stays offline.
      record.phase = 'tracking';
      record.cursor = record.repositories.findIndex((row) => row.status !== 'no_change');
      record.availableAt = new Date(Date.parse(now) + 60000).toISOString();
    }
    await put(db, record);
    await put(
      db,
      buildEventRow({
        executionId: record.executionId,
        eventId: ids(),
        now,
        actor: 'tracker-sync',
        type: 'v2.tracker.' + type,
        summary,
      }),
      true,
    );
    return failure ? 'retry' : 'done';
  });
}
