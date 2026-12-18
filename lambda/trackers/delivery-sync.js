import { randomUUID } from 'node:crypto';
import { mapWithConcurrency } from '../shared/concurrency.js';
import {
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
} from '../shared/tracker-delivery-comments.js';
const CLAIM_LEASE_MS = 90_000;
const SCHEDULED_CONCURRENCY = 5;

const sanitizedError = (error) => ({
  code: error?.code || error?.name || 'TRACKER_SYNC_FAILED',
  message: String(error?.message || 'Tracker synchronization failed').slice(0, 500),
  ...(error?.extra?.reconnect === true ? { reconnect: true } : {}),
});

const isPermanentTrackerWriteError = (error) => [401, 403].includes(Number(error?.status));

const createDeliverySynchronizer = ({
  store,
  resolveBinding,
  getTrackerProvider,
  trackerContext,
  getPullRequestStatus,
  applicationUrl = process.env.APPLICATION_URL,
  broadcast,
  clock = () => new Date(),
  ids = randomUUID,
  maxTrackerWriteAttempts = MAX_TRACKER_WRITE_ATTEMPTS,
}) => {
  const emit = async (sync, type, summary) => {
    try {
      await store.appendEvent?.({
        executionId: sync.executionId,
        type,
        actor: 'tracker-sync',
        summary,
      });
    } catch {
      // Timeline events are best-effort and never control synchronization.
      return;
    }
    try {
      await broadcast?.(sync.intentId, {
        action: 'agent.note',
        executionId: sync.executionId,
        intentId: sync.intentId,
        projectId: sync.projectId,
        noteType: type,
        summary,
      });
    } catch {
      // Realtime delivery is best-effort; the persisted event appears on reload.
    }
  };

  const update = (sync, claimId, state, fields = {}) =>
    store.updateTrackerSync({
      executionId: sync.executionId,
      claimId,
      state,
      fields: { lastCheckedAt: clock().toISOString(), ...fields },
    });

  const trackerWriteFailed = async (sync, claimId, error) => {
    const reconnect =
      error?.extra?.reconnect === true || error?.code === 'TRACKER_BINDING_NOT_READY';
    if (reconnect) {
      // Retaining the nonterminal state releases the claim and moves the record
      // to the back of the scheduling index. Human repair never consumes the
      // write retry budget, including for bindings awaiting migration consent.
      const lastError = { ...sanitizedError(error), reconnect: true };
      await update(sync, claimId, sync.state, { lastError });
      if (!sync.lastError?.reconnect || sync.lastError.code !== lastError.code) {
        await emit(sync, 'v2.tracker.failed', 'Reconnect Jira to resume tracker synchronization');
      }
      return { state: sync.state, reconnect: true };
    }
    const attempts = Number(sync.attempts || 0) + 1;
    const permanent = isPermanentTrackerWriteError(error);
    const blocked = permanent || attempts >= maxTrackerWriteAttempts;
    await update(sync, claimId, blocked ? 'BLOCKED' : sync.state, {
      attempts,
      lastError: sanitizedError(error),
    });
    await emit(
      sync,
      blocked ? 'v2.tracker.blocked' : 'v2.tracker.failed',
      permanent
        ? 'Tracker synchronization stopped after a non-retryable authorization failure'
        : blocked
          ? `Tracker synchronization stopped after ${attempts} failed write attempts`
          : `Tracker write attempt ${attempts} failed`,
    );
    return { blocked, attempts, permanent };
  };

  const ensureComment = async ({ sync, binding, provider, ctx, phrase, body, matchExisting }) => {
    const intentUrl = intentUrlFor(applicationUrl, sync);
    const comments = await provider.getIssueDiscussion(
      ctx,
      binding.externalProjectKey,
      sync.source.resourceId,
    );
    const existing = matchExisting
      ? matchExisting(comments, body, intentUrl)
      : hasDeliveryComment(comments, phrase, intentUrl);
    if (existing) return { existing: true };
    await provider.addIssueComment(ctx, binding.externalProjectKey, sync.source.resourceId, body);
    return { existing: false };
  };

  const processClaimed = async (sync, claimId) => {
    const binding = await resolveBinding(sync.projectId, sync.source.bindingId);
    if (!binding) {
      await update(sync, claimId, 'BLOCKED', {
        lastError: { code: 'TRACKER_BINDING_NOT_FOUND', message: 'Tracker binding not found' },
      });
      await emit(sync, 'v2.tracker.blocked', 'Tracker binding no longer exists');
      return { state: 'BLOCKED' };
    }

    const provider = getTrackerProvider(binding.provider, binding.instance);
    const ctx = trackerContext(sync.projectId, binding);

    if (sync.state === 'PR_CREATED') {
      try {
        await ensureComment({
          sync,
          binding,
          provider,
          ctx,
          phrase: createdPhraseFor(sync),
          body: createdComment(sync, applicationUrl),
        });
      } catch (error) {
        return trackerWriteFailed(sync, claimId, error);
      }
      await update(sync, claimId, 'WAITING_FOR_MERGE', {
        attempts: 0,
        lastError: null,
        createdCommentedAt: clock().toISOString(),
      });
      await emit(
        sync,
        'v2.tracker.commented',
        commentSummary(sync, 'Added tracker delivery comment'),
      );
      return { state: 'WAITING_FOR_MERGE' };
    }

    if (sync.state === 'WAITING_FOR_MERGE') {
      const incompleteIdentity =
        !Array.isArray(sync.pullRequests) ||
        sync.pullRequests.length === 0 ||
        sync.pullRequests.some(
          (pr) => !pr?.provider || !pr?.repoId || pr.prNumber === null || pr.prNumber === undefined,
        );
      if (incompleteIdentity) {
        await update(sync, claimId, 'BLOCKED', {
          lastError: {
            code: 'PR_IDENTITY_INCOMPLETE',
            message: 'One or more final pull request identities are incomplete',
          },
        });
        await emit(
          sync,
          'v2.tracker.blocked',
          'Tracker synchronization stopped because final pull request identity is incomplete',
        );
        return { state: 'BLOCKED' };
      }

      let statuses;
      try {
        statuses = await Promise.all(
          sync.pullRequests.map((pr) =>
            getPullRequestStatus({
              projectId: sync.projectId,
              provider: pr.provider,
              repository: pr.repoId,
              number: pr.prNumber,
            }),
          ),
        );
      } catch (error) {
        await update(sync, claimId, 'WAITING_FOR_MERGE', {
          lastError: sanitizedError(error),
        });
        return { state: 'WAITING_FOR_MERGE', unavailable: true };
      }
      if (statuses.some((status) => !status?.state)) {
        await update(sync, claimId, 'WAITING_FOR_MERGE', {
          lastError: {
            code: 'PR_STATUS_UNAVAILABLE',
            message: 'One or more pull request statuses are unavailable',
          },
        });
        return { state: 'WAITING_FOR_MERGE', unavailable: true };
      }
      if (statuses.some((status) => status.state === 'closed')) {
        await update(sync, claimId, 'BLOCKED', {
          lastError: {
            code: 'PR_CLOSED_WITHOUT_MERGE',
            message: 'A final pull request was closed without merging',
          },
        });
        await emit(
          sync,
          'v2.tracker.blocked',
          'Tracker synchronization stopped because a final pull request was closed',
        );
        return { state: 'BLOCKED' };
      }
      if (statuses.every((status) => status.state === 'merged')) {
        await update(sync, claimId, 'PR_MERGED', {
          attempts: 0,
          lastError: null,
        });
        return { state: 'PR_MERGED' };
      }
      await update(sync, claimId, 'WAITING_FOR_MERGE', { lastError: null });
      return { state: 'WAITING_FOR_MERGE' };
    }

    if (sync.state === 'PR_MERGED') {
      try {
        await ensureComment({
          sync,
          binding,
          provider,
          ctx,
          phrase: mergedPhraseFor(sync),
          body: mergedComment(sync),
          matchExisting: hasMergedDeliveryComment,
        });
        if (typeof provider.closeIssue === 'function') {
          await provider.closeIssue(ctx, binding.externalProjectKey, sync.source.resourceId);
        }
      } catch (error) {
        return trackerWriteFailed(sync, claimId, error);
      }
      await update(sync, claimId, 'COMPLETED', {
        attempts: 0,
        lastError: null,
        mergedCommentedAt: clock().toISOString(),
        closedAt: typeof provider.closeIssue === 'function' ? clock().toISOString() : null,
      });
      await emit(
        sync,
        'v2.tracker.merged_commented',
        commentSummary(sync, 'Added merged delivery comment'),
      );
      if (typeof provider.closeIssue === 'function') {
        await emit(sync, 'v2.tracker.closed', `Closed ${trackerIssueLabel(sync)}`);
      }
      return { state: 'COMPLETED' };
    }

    await update(sync, claimId, 'BLOCKED', {
      lastError: { code: 'INVALID_TRACKER_SYNC_STATE', message: `Unexpected state: ${sync.state}` },
    });
    return { state: 'BLOCKED' };
  };

  const process = async (candidate) => {
    const claimId = ids();
    const claimExpiresAt = new Date(clock().getTime() + CLAIM_LEASE_MS).toISOString();
    const claimed = await store.claimTrackerSync({
      executionId: candidate.executionId,
      claimId,
      claimExpiresAt,
      now: clock().toISOString(),
    });
    if (!claimed) return { claimed: false };
    try {
      return await processClaimed(claimed, claimId);
    } catch (error) {
      // Keep ownership until the short lease expires so another worker cannot overlap this retry.
      await update(claimed, claimId, claimed.state, {
        lastError: sanitizedError(error),
      }).catch(() => {});
      return { state: claimed.state, error: sanitizedError(error) };
    }
  };

  const runScheduled = async ({ limit = 25, concurrency = SCHEDULED_CONCURRENCY } = {}) => {
    const candidates = await store.listTrackerSyncs({ limit });
    const results = await mapWithConcurrency(candidates, concurrency, async (candidate) => {
      try {
        return await process(candidate);
      } catch (error) {
        return { error: sanitizedError(error) };
      }
    });
    return { processed: results.length, results };
  };

  return { process, runScheduled };
};

export {
  CREATED_PHRASE,
  CREATED_TASK_PHRASE,
  MERGED_PHRASE,
  MERGED_MR_PHRASE,
  branchUrlFor,
  createdPhraseFor,
  mergedPhraseFor,
  trackerIssueLabel,
  MAX_TRACKER_WRITE_ATTEMPTS,
  createdComment,
  mergedComment,
  hasDeliveryComment,
  hasMergedDeliveryComment,
  createDeliverySynchronizer,
};
