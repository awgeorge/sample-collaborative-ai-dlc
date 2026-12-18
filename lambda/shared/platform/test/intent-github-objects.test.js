import { afterEach, beforeEach, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createGitHubObjects } from '../intent-github-objects.js';
import { githubFixture } from './intent-github-fixture.js';

const projectId = randomUUID();
let f, git, binding, pin;
beforeEach(async () => {
  f = await githubFixture(projectId, ['sample/app']);
  git = createGitHubObjects(f.access);
  [binding] = f.bindings;
  pin = await git.pin(projectId, binding);
});
afterEach(async () => f?.cleanup());

it('rejects a truncated recursive tree and a blob that differs from its pinned object', async () => {
  f.faults.truncated = true;
  await expect(git.checkout(projectId, [binding], [pin])).rejects.toThrow();
  f.faults.truncated = false;
  f.faults.corrupt = true;
  await expect(git.checkout(projectId, [binding], [pin])).rejects.toThrow();
  expect(f.writes).toEqual([]);
});

it('reconciles a lost reply to an exact merge commit with the reviewed unit and original head as parents', async () => {
  const seed = { entries: await git.checkout(projectId, [binding], [pin]) };
  expect(seed.entries.find(([name]) => name === 'workspace/dir/run')[1]).toBe('exec');
  const branch = 'aidlc/test';
  const common = {
    projectId,
    binding,
    multi: false,
    seed,
    branch,
    pin,
    date: new Date().toISOString(),
    key: 'job',
  };
  const initial = await git.prepare({ ...common, checkpoint: seed });
  await git.publish(projectId, binding, initial);
  const checkpoint = { entries: seed.entries.filter(([name]) => name !== 'workspace/readme') };
  checkpoint.entries.push(['workspace/change', 'file', Buffer.from('new').toString('base64')]);
  const next = await git.prepare({
    ...common,
    prior: initial,
    checkpoint,
    lane: { base: pin, branch: branch + '--s1-unit-app', checkpoint },
  });
  f.faults.lost = binding.repo;
  await expect(git.publish(projectId, binding, next)).rejects.toThrow();
  expect(f.writes).toHaveLength(3);
  await git.publish(projectId, binding, next);
  await git.verify(projectId, binding, next);
  expect(f.writes).toHaveLength(3);
  expect(f.git(binding.repo, ['show', '-s', '--format=%P', branch])).toBe(
    pin.sha + ' ' + next.unit.sha,
  );
  expect(f.git(binding.repo, ['show', branch + ':change'])).toBe('new');
  expect(f.git(binding.repo, ['ls-tree', '-r', '--name-only', branch])).not.toContain('readme');
  expect(f.head(binding.repo, 'main')).toBe(pin.sha);
  f.git(binding.repo, ['update-ref', 'refs/heads/' + branch, next.unit.sha]);
  await expect(git.verify(projectId, binding, next)).rejects.toThrow();
  await expect(git.publish(projectId, binding, next)).rejects.toThrow();
  expect(f.writes).toHaveLength(3);
});

it('refuses unexpected Git metadata and workflow writes before publishing any branch', async () => {
  const seed = { entries: await git.checkout(projectId, [binding], [pin]) };
  for (const path of ['.git/config', '.github/workflows/unsafe.yml']) {
    const checkpoint = { entries: [...seed.entries, ['workspace/' + path, 'file', 'eA==']] };
    await expect(git.prepare({ projectId, binding, pin, seed, checkpoint })).rejects.toThrow();
  }
  expect(f.writes).toEqual([]);
});

it('keeps both lane histories for identical edits and rechecks authorization before any ref mutation', async () => {
  const seed = { entries: await git.checkout(projectId, [binding], [pin]) };
  const checkpoint = { entries: [...seed.entries, ['workspace/other', 'file', 'YQ==']] };
  const branch = 'aidlc/identical';
  const common = {
    projectId,
    binding,
    multi: false,
    seed,
    branch,
    pin,
    date: new Date().toISOString(),
    checkpoint,
  };
  const first = await git.prepare({
    ...common,
    key: 'one',
    lane: { base: pin, branch: branch + '--s1-unit-one', checkpoint },
  });
  await expect(
    git.publish(projectId, binding, first, async () => {
      throw new Error('revoked');
    }),
  ).rejects.toThrow('revoked');
  expect(f.writes).toHaveLength(0);
  await git.publish(projectId, binding, first);
  const next = await git.prepare({
    ...common,
    key: 'two',
    prior: first,
    lane: { base: pin, branch: branch + '--s1-unit-two', checkpoint },
  });
  expect(next.tree).toBe(first.tree);
  expect(next.sha).not.toBe(first.sha);
  await git.publish(projectId, binding, next);
  expect(f.git(binding.repo, ['show', '-s', '--format=%P', branch])).toBe(
    first.sha + ' ' + next.unit.sha,
  );
});
