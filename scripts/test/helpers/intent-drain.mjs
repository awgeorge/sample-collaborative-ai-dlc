import assert from 'node:assert/strict';
import { drainBinding, queueDepth, queueInventory } from './quorum-restore.mjs';

export function maintenance(binding) {
  const verifier = {
    ...drainBinding(binding),
    storage_account: binding.prefix + 'ijobs',
    database_user: binding.prefix + '-intent-drain',
    partition_count: 6,
    hub_name: 'IntentRunV1',
  };
  binding.drain_client_id = verifier.client_id;
  const row = { active: null, initialized: false, runs: 0, signals: 0, jobs: 0 };
  const state = { row, verifier, occupied: new Set(), instances: [], depth: 0, scans: 0 };
  const options = {
    drainCredential: { getToken: async (scope) => ({ token: scope }) },
    drainDatabase: async (target, credential, work) => {
      assert.deepEqual(target, verifier);
      assert.equal(credential, options.drainCredential);
      return work(
        async () => ({ ...row }),
        async (previous, next) => {
          assert.equal(row.active, previous);
          row.active = next;
          row.initialized ||= !!next;
        },
      );
    },
  };
  async function scan(url, request) {
    const { origin, pathname } = new URL(url);
    assert.equal(request.redirect, 'error');
    assert.equal(request.cache, 'no-store');
    if (origin === 'https://management.azure.com') {
      state.scans++;
      assert.ok(pathname.endsWith('/aidlctestijobs/queueServices/default/queues'));
      return Response.json(state.inventory ?? queueInventory(verifier));
    }
    if (request.method === 'HEAD') {
      assert.equal(origin, 'https://aidlctestijobs.queue.core.windows.net');
      return queueDepth(state.depth);
    }
    if (request.method === 'GET') {
      assert.equal(origin, 'https://aidlctestijobs.table.core.windows.net');
      assert.equal(pathname, '/IntentRunV1Instances()');
      return Response.json({ value: state.instances });
    }
    assert.equal(request.method, 'POST');
    assert.equal(pathname, '/.management/listSessions');
    assert.equal(request.headers.Authorization, 'Bearer https://dynamicsessions.io/.default');
    const value = state.occupied.has(origin) ? [{}] : [];
    return Response.json({ value, count: value.length });
  }
  return { state, options, scan, env: { INTENT_DRAIN_BINDING: JSON.stringify(verifier) } };
}
