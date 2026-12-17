import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

// The service assigns a version ID after the write. The next conditional
// PUT commits to that ID and all earlier versions. Keep the body unchanged
// so older receipts and approval hashes retain their original meaning.
export function advanceChain(parent, version, sha256) {
  return digest([parent, version, sha256 ?? null]);
}

export function verifyChain(scope, versions, live) {
  let root = digest(['quorum-journal-v1', scope]);
  let linked = false;
  for (const { version, parent, sha256, deleted } of versions.toReversed()) {
    if (deleted) throw new Error('Deleted Quorum journal history');
    if (linked || parent !== undefined || sha256 !== undefined) {
      if (parent !== root || !/^[a-f0-9]{64}$/.test(sha256))
        throw new Error('Broken Quorum journal chain');
      linked = true;
    }
    // Legacy versions have no content commitment. Include their identities
    // so their later removal also invalidates the first linked checkpoint.
    root = advanceChain(root, version, sha256);
  }
  if (linked && live.sha256 !== versions[0].sha256)
    throw new Error('Quorum journal content changed');
  return root;
}

// Walk backwards from the legacy rollback to its verified baseline. Each
// intermediate version matters, including null submission markers. Never
// search past an unrelated release for an older matching worker.
export async function rollbackHistory(journal, legacy, replay) {
  const versions = journal.versions;
  const start = replay ? 1 : 0;
  if (versions[start]?.version !== legacy.version)
    throw new Error('Stale Quorum journal reconciliation');
  const snapshots = [legacy];
  if (versions[0].deleted || versions[start].deleted)
    throw new Error('Deleted Quorum journal history');
  for (const item of versions.slice(start + 1)) {
    if (item.deleted || snapshots.length >= 64)
      throw new Error('Incomplete or excessive Quorum journal history');
    const snapshot = await journal.readVersion(item.version);
    snapshots.push(snapshot);
    if (!snapshot.state.pending) break;
  }
  const baseline = snapshots.at(-1).state;
  if (baseline.pending || !baseline.current || snapshots.length < 2)
    throw new Error('Missing Quorum journal baseline');
  // Commit to exact bytes and version identities, including retry pairs
  // which could disappear together without breaking the remaining sequence.
  const ordered = snapshots.toReversed();
  const historyHash = digest([
    'quorum-reconciliation-v1',
    baseline.scope,
    ordered.map(({ version, sha256 }) => [version, sha256]),
  ]);
  const checkpoints = ordered.slice(1);
  if (!legacy.state.pending) checkpoints.pop();
  const boundary = checkpoints.findLastIndex(({ state }) => !state.pending.rollback);
  if (boundary < 0) throw new Error('Missing displaced Quorum release');
  return {
    versionsChecked: snapshots.length,
    historyHash,
    source: checkpoints[boundary],
    forward: checkpoints.slice(0, boundary + 1),
    rollback: checkpoints.slice(boundary + 1),
    baseline,
    async verify() {
      if (!isDeepStrictEqual(versions, await journal.listVersions()))
        throw new Error('Quorum journal history changed during verification');
    },
  };
}

// Replay the stopped-site publisher's exact marker / accepted-ID pairs.
// Replacing only the last ID is legal after a provider-confirmed failure.
// Return those overwritten attempts so the deployer can check them too.
export function verifyCheckpoints(history, record) {
  const { baseline, source, forward, rollback } = history;
  const seen = baseline.current.operations.map(
    (entry, index) =>
      new Set([
        entry.operation.toLowerCase(),
        baseline.previous?.operations[index].operation.toLowerCase(),
      ]),
  );
  const replacedAttempts = [];
  for (const [snapshots, attempt] of [
    [forward, source.state.pending],
    [rollback, record],
  ]) {
    let prior = [];
    for (let i = 0; i < snapshots.length; i += 2) {
      const marker = snapshots[i].state;
      const accepted = snapshots[i + 1]?.state;
      const operations = accepted?.pending.operations;
      const tail = operations?.at(-1);
      if (!tail?.operation) throw new Error('Unresolved OneDeploy submission in Quorum journal');
      const prefix = operations.slice(0, -1);
      const ids = seen[prefix.length];
      const id = tail.operation.toLowerCase();
      if (ids.has(id)) throw new Error('Reused OneDeploy operation for ' + tail.target);
      ids.add(id);
      if (operations.length === prior.length) {
        replacedAttempts.push(prior);
        prior = prior.slice(0, -1);
      }
      const expected = {
        ...attempt,
        operations: [...prefix, { target: tail.target, operation: null }],
      };
      if (
        !isDeepStrictEqual(prefix, prior) ||
        !isDeepStrictEqual(marker, { ...baseline, pending: expected }) ||
        !isDeepStrictEqual(accepted, { ...baseline, pending: { ...attempt, operations } })
      )
        throw new Error('Inconsistent Quorum journal checkpoints');
      prior = operations;
    }
    if (!isDeepStrictEqual(prior, attempt.operations))
      throw new Error('Missing Quorum journal checkpoints');
  }
  return replacedAttempts;
}
