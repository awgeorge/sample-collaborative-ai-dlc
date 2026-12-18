import { randomUUID } from 'node:crypto';
import { it, expect, vi } from 'vitest';
import { newDeliveryMarker } from '../../delivery-marker.js';
import { createGitHubDelivery } from '../intent-github-delivery.js';
import { githubFixture } from './intent-github-fixture.js';
import { deliveryFixture } from './intent-delivery-fixture.js';

async function setup({ onTestFinished }) {
  const github = await githubFixture(randomUUID(), ['team/app']);
  onTestFinished(github.cleanup);
  const {
    git,
    head,
    bindings: [binding],
  } = github;
  const { repo, baseBranch } = binding;
  const branch = 'aidlc/run-1';
  const initial = head(repo, 'main');
  const tree = git(repo, ['rev-parse', initial + '^{tree}']);
  const headSha = git(repo, ['commit-tree', tree, '-p', initial, '-m', 'work']);
  git(repo, ['update-ref', 'refs/heads/' + branch, headSha]);
  const remote = deliveryFixture(github);
  const provider = createGitHubDelivery(remote.access);
  const row = { repoId: repo, baseBranch, branch, headSha };
  const record = vi.fn(async () => (row.deliveryMarker ??= newDeliveryMarker()));
  const publish = () => provider.publish(binding, row, record);
  const cleanup = (before = vi.fn()) => provider.cleanup(binding, row, [], before);
  return { ...github, ...remote, initial, repo, record, row, publish, cleanup };
}

it('recovers a lost creation after close, tracks reopen and never recreates or retargets', async (t) => {
  const f = await setup(t);
  f.faults.lostCreate = f.repo;
  await expect(f.publish()).rejects.toThrow('GitHub repository request failed');
  const [pull] = f.pulls;
  expect(pull.draft).toBe(true);
  expect(pull.body).toContain(f.row.deliveryMarker);
  pull.state = 'closed';
  const description = pull.body;
  pull.body = '';
  expect((await f.publish()).status).toBe('uncertain');
  pull.body = description;
  Object.assign(f.row, await f.publish());
  expect(f.row.prState).toBe('closed');
  expect(f.row.pr.prUrl).toBe('https://github.com/team/app/pull/1');
  pull.state = 'open';
  expect((await f.publish()).prState).toBe('open');
  pull.base.ref = 'other';
  expect((await f.publish()).status).toBe('uncertain');
  expect(f.pulls).toHaveLength(1);
  expect(f.record).toHaveBeenCalledOnce();
});

it('reuses exact open requests and rejects foreign, moved or retargeted heads', async (t) => {
  const f = await setup(t);
  await f.publish();
  const [pull] = f.pulls;
  delete f.row.deliveryMarker;
  pull.body = '';
  expect((await f.publish()).prState).toBe('open');
  pull.base.ref = 'other';
  expect((await f.publish()).status).toBe('uncertain');
  pull.base.ref = 'main';
  pull.head.sha = f.initial;
  expect((await f.publish()).status).toBe('uncertain');
  pull.head.repo.id = 45;
  await expect(f.publish()).rejects.toThrow();
  expect(f.record).toHaveBeenCalledOnce();
});

it.for([false, true])(
  'verifies delivery on the current target and recovers missing refs (squash %s)',
  async (squash, t) => {
    const f = await setup(t);
    Object.assign(f.row, await f.publish());
    f.merge(f.pulls[0], squash);
    const sha = f.head(f.repo, 'main');
    f.git(f.repo, ['update-ref', 'refs/heads/main', f.initial]);
    expect((await f.publish()).status).toBe('uncertain');
    f.git(f.repo, ['update-ref', 'refs/heads/main', sha]);
    Object.assign(f.row, await f.publish());
    expect(f.row.prState).toBe('merged');
    f.faults.lostDelete = f.repo;
    await expect(f.cleanup()).rejects.toThrow();
    expect(await f.cleanup()).toBe('removed');
    expect(f.deleted).toEqual([f.repo]);
    expect(f.head(f.repo, 'main')).toBe(sha);
  },
);

it('retains branches in use or protected and fails closed on a concurrent push', async (t) => {
  const f = await setup(t);
  Object.assign(f.row, await f.publish());
  f.merge(f.pulls[0]);
  Object.assign(f.row, await f.publish());
  const pull = f.pulls[0];
  f.pulls.push({
    ...pull,
    state: 'open',
    number: 2,
    head: { ...pull.head, ref: 'other' },
    base: { ...pull.base, ref: f.row.branch },
  });
  expect(await f.cleanup()).toBe('retained');
  f.pulls.pop();
  f.faults.protected = f.row.branch;
  expect(await f.cleanup()).toBe('retained');
  delete f.faults.protected;
  const move = () => f.git(f.repo, ['update-ref', 'refs/heads/' + f.row.branch, f.initial]);
  await expect(f.cleanup(move)).rejects.toThrow();
  expect(await f.cleanup()).toBe('retained');
  expect(f.head(f.repo, f.row.branch)).toBe(f.initial);
  expect(f.deleted).toEqual([]);
});

it('preserves unmerged history even if the final tree has no net changes', async (t) => {
  const f = await setup(t);
  f.row.status = 'no_change';
  expect(await f.cleanup()).toBe('retained');
  f.row.headSha = f.initial;
  f.git(f.repo, ['update-ref', 'refs/heads/' + f.row.branch, f.initial]);
  expect(await f.cleanup()).toBe('removed');
  expect(f.pulls).toEqual([]);
});
