import { deliveryView } from '../../final-delivery-view.js';
import { it, expect, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { syncGitHubIssue } from '../intent-github-sync.js';
import { issueFixture } from './intent-issue-fixture.js';
import { queueIssue, reconcileIssue } from '../postgres/intent-tracker.js';
import { newDeliveryMarker } from '../../delivery-marker.js';

function setup() {
  const binding = { repo: 'team/web', repositoryId: 10, projectId: 'p' };
  const remote = issueFixture(binding);
  const pin = {
    binding,
    origin: 'https://dashboard.invalid',
    nodeId: remote.issue.node_id,
    number: 7,
  };
  const record = {
    scope: { projectId: 'p', intentId: 'intent' },
    executionId: 'intent',
    status: 'succeeded',
    phase: 'cleanup',
    repositories: [
      {
        status: 'succeeded',
        prState: 'merged',
        pr: {
          repoId: binding.repo,
          provider: 'github',
          prNumber: 12,
          branch: 'aidlc/run',
          prUrl: 'https://github.com/team/web/pull/12',
        },
      },
      { status: 'no_change' },
    ],
    tracker: { state: 'PR_MERGED', attempts: 0, marker: newDeliveryMarker(), due: true },
  };
  const send = (before = vi.fn()) => syncGitHubIssue(remote.access, { ...record, pin }, before);
  return { record, remote, pin, send };
}

it('rejects issue transfers, PRs and incomplete delivery before commenting or closing', async () => {
  for (const patch of [
    { node_id: 'other' },
    { number: 8 },
    { pull_request: {} },
    { html_url: 'https://github.com/other/repo/issues/7' },
  ]) {
    const { remote, send } = setup();
    Object.assign(remote.issue, patch);
    await expect(send()).rejects.toThrow();
    expect(remote.writes).toEqual([]);
  }
  const { remote, send, record } = setup();
  record.repositories[0].prState = 'closed';
  await expect(send()).rejects.toThrow();
  expect(remote.access).not.toHaveBeenCalled();
  record.phase = 'tracking';
  record.tracker.due = false;
  queueIssue(record, 'now');
  expect(record.tracker.due).toBe(false);
  const unchanged = { status: 'no_change' };
  queueIssue(unchanged, 'now');
  expect(unchanged.tracker).toBeUndefined();
});

it('fences the close separately from the merge comment and preserves an existing closure', async () => {
  const { remote, send } = setup();
  const guard = vi.fn().mockResolvedValueOnce(true).mockRejectedValueOnce(new Error('lease lost'));
  await expect(send(guard)).rejects.toThrow('lease lost');
  expect(remote.writes).toEqual(['comment']);
  remote.issue.state = 'closed';
  await send();
  expect(remote.writes).toEqual(['comment']);
});

it.for(['denied', 'exhausted'])(
  'blocks %s issue writes without preventing cleanup',
  async (mode) => {
    const { record, remote, pin } = setup();
    if (mode === 'denied') remote.faults.forbidden = true;
    else {
      record.tracker.attempts = 9;
      remote.access.mockRejectedValue(new Error('private credentials'));
    }
    const context = {
      db: { query: async () => ({ rows: [] }) },
      meta: { executionId: record.executionId },
      run: { plan: { githubIssue: pin } },
      record,
    };
    const put = vi.fn();
    const outcome = await reconcileIssue({
      owned: (_ticket, fn) => fn(context),
      ticket: structuredClone(record),
      clock: () => new Date().toISOString(),
      ids: randomUUID,
      put,
      provider: { syncIssue: (...args) => syncGitHubIssue(remote.access, ...args) },
    });
    expect(outcome).toBe('retry');
    expect(record).toMatchObject({
      phase: 'cleanup',
      status: 'succeeded',
      tracker: { due: false, state: 'BLOCKED' },
    });
    const view = deliveryView({}, { ...record, hostedGitHub: true });
    expect(view.issueSync).toBe('blocked');
    expect(JSON.stringify(view)).not.toContain(record.tracker.marker);
    expect(view).not.toHaveProperty('tracker');
    expect(remote.writes).toEqual([]);
    expect(put.mock.calls.at(-1)[1].eventType).toBe('v2.tracker.blocked');
    expect(JSON.stringify(put.mock.calls)).not.toContain('private credentials');
  },
);
