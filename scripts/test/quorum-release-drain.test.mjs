import assert from 'node:assert/strict';
import test from 'node:test';
import { withVerifiedDrain } from '../quorum-drain.mjs';
import { drainBinding, queueDepth, queueInventory } from './helpers/quorum-restore.mjs';

const source = {
  prefix: 'aidlctest',
  subscription_id: '11111111-1111-1111-1111-111111111111',
  tenant_id: '22222222-2222-2222-2222-222222222222',
  client_id: '33333333-3333-3333-3333-333333333333',
  pool_origin: 'https://source.fixture.region.azurecontainerapps.io',
};
const target = { pool_origin: 'https://target.fixture.region.azurecontainerapps.io' };
function fixture(partitions = 4) {
  const verifier = { ...drainBinding(source), partition_count: partitions };
  const state = {
    counts: { edits: 0, signals: 0, dispatches: 0 },
    logs: [],
    calls: [],
    metadata: [],
    inventories: 0,
  };
  const options = {
    source,
    target,
    env: { QUORUM_DRAIN_BINDING: JSON.stringify(verifier) },
    credential: { getToken: async (scope) => ({ token: scope }) },
    database: async (binding, identity, work) => {
      assert.deepEqual(binding, verifier);
      assert.equal(identity, options.credential);
      return work(async () => state.counts);
    },
    log: (line) => state.logs.push(line),
    fetcher: async (url, request) => {
      state.calls.push(url);
      assert.equal(request.redirect, 'error');
      assert.ok(request.signal instanceof AbortSignal);
      const { origin, pathname, searchParams } = new URL(url);
      assert.equal(request.cache, 'no-store');
      if (origin === 'https://management.azure.com') {
        assert.equal(request.method, 'GET');
        assert.equal(
          pathname,
          '/subscriptions/' +
            source.subscription_id +
            '/resourceGroups/aidlctest-platform/providers/Microsoft.Storage/storageAccounts/aidlctestqjobs/queueServices/default/queues',
        );
        assert.equal(request.headers.Authorization, 'Bearer https://management.azure.com/.default');
        state.inventories++;
        const data = queueInventory(verifier);
        return state.inventory?.(data) ?? Response.json(data);
      }
      if (request.method === 'HEAD') {
        assert.equal(origin, 'https://aidlctestqjobs.queue.core.windows.net');
        assert.equal(searchParams.toString(), 'comp=metadata');
        assert.equal(request.headers.Authorization, 'Bearer https://storage.azure.com/.default');
        assert.ok(request.headers['x-ms-date']);
        assert.ok(request.headers['x-ms-version']);
        state.metadata.push(pathname);
        return state.depth?.(pathname) ?? queueDepth(0);
      }
      if (request.method === 'GET') {
        assert.equal(origin, 'https://aidlctestqjobs.table.core.windows.net');
        assert.equal(pathname, '/QuorumEditV1Instances()');
        assert.equal(searchParams.get('$select'), 'RuntimeStatus');
        assert.equal(request.headers.Authorization, 'Bearer https://storage.azure.com/.default');
        return (
          state.table?.(searchParams) ?? Response.json({ value: [{ RuntimeStatus: 'Completed' }] })
        );
      }
      assert.equal(request.method, 'POST');
      assert.ok([source.pool_origin, target.pool_origin].includes(origin));
      assert.equal(pathname, '/.management/listSessions');
      assert.equal(searchParams.get('skip'), '0');
      assert.equal(request.headers.Authorization, 'Bearer https://dynamicsessions.io/.default');
      return state.session?.(origin) ?? Response.json({ value: [], count: 0, nextLink: null });
    },
  };
  return { state, check: () => withVerifiedDrain(options, ({ check }) => check()), options };
}

test('scans every status page including empty pages and fails closed on unknown or parked instances', async () => {
  for (const status of [
    'Pending',
    'Running',
    'Suspended',
    'ContinuedAsNew',
    'Unexpected',
    undefined,
    'Failed',
  ]) {
    const { state, check } = fixture();
    state.table = (params) => {
      if (!params.get('NextPartitionKey'))
        return Response.json(
          { value: [] },
          {
            headers: {
              'x-ms-continuation-NextPartitionKey': 'x+&/=',
              'x-ms-continuation-NextRowKey': 'next',
            },
          },
        );
      assert.equal(params.get('NextPartitionKey'), 'x+&/=');
      assert.equal(params.get('NextRowKey'), 'next');
      return Response.json({ value: [{ RuntimeStatus: status }] });
    };
    if (status === 'Failed') assert.equal((await check()).active, 0);
    else await assert.rejects(check(), /work remains/);
    assert.equal(state.calls.filter((url) => url.includes('.table.core.')).length, 2);
  }
});

test('active source and target sessions or database work block without logging provider data', async () => {
  for (const origin of [source.pool_origin, target.pool_origin]) {
    const { state, check } = fixture();
    state.session = (url) =>
      url === origin
        ? Response.json({
            value: [{ identifier: 'private-id' }],
            count: 1,
            nextLink: 'https://outside.example.org',
          })
        : undefined;
    await assert.rejects(check(), /work remains/);
    assert.equal(state.calls.filter((url) => url.includes('/.management/listSessions')).length, 2);
    assert.doesNotMatch(state.logs.join(' '), /private-id|outside|Bearer/);
  }
  for (const name of ['edits', 'signals', 'dispatches']) {
    const { state, check } = fixture();
    state.counts[name] = 1;
    await assert.rejects(check(), /work remains/);
    assert.match(state.logs[0], new RegExp(name));
  }
});

test('denied, missing, incomplete or redirected evidence cannot authorize a drain', async () => {
  for (const failure of [
    { table: () => new Response(null, { status: 403 }) },
    {
      table: () =>
        Response.json({ value: [] }, { headers: { 'x-ms-continuation-NextRowKey': 'orphan' } }),
    },
    { table: () => Response.json({}) },
    { session: () => new Response(null, { status: 302 }) },
    { session: () => Response.json({ value: [], count: 1 }) },
    {
      session: () =>
        Response.json({ value: [], count: 0, nextLink: 'https://outside.example.org' }),
    },
  ]) {
    const { state, check } = fixture();
    Object.assign(state, failure);
    await assert.rejects(check(), /Quorum/);
    assert.deepEqual(state.logs, []);
  }
  for (const change of [
    { client_id: source.client_id },
    { database_host: 'other' },
    { storage_account: 'other' },
    { hub_name: 'another/route' },
    ...[undefined, 0, 1.5, '4', 17].map((partition_count) => ({ partition_count })),
  ]) {
    const { state, options, check } = fixture();
    options.env.QUORUM_DRAIN_BINDING = JSON.stringify({ ...drainBinding(source), ...change });
    await assert.rejects(check(), /drain binding/);
    assert.deepEqual(state.calls, []);
  }
});

test('checks work items and every zero-padded control partition on both sides of the scan', async () => {
  for (const partitions of [1, 4, 16]) {
    const { state, check } = fixture(partitions);
    const receipt = await check();
    assert.equal(receipt.queuesChecked, partitions + 1);
    assert.equal(receipt.queued, 0);
    assert.equal(state.inventories, 2);
    const expected = [
      '/quorumeditv1-workitems',
      ...Array.from(
        { length: partitions },
        (_, i) => '/quorumeditv1-control-' + (i < 10 ? '0' : '') + i,
      ),
    ];
    assert.deepEqual(state.metadata, [...expected, ...expected]);
    assert.deepEqual(state.logs, []);
  }
});

test('rejects missing, extra, duplicate, foreign and incomplete queue inventories before reading counts', async () => {
  for (const alter of [
    (data) => data.value.pop(),
    (data) => data.value.push({ name: 'quorumeditv1-control-04' }),
    (data) => (data.value[0] = data.value[1]),
    (data) => (data.value[0].id = data.value[0].id.replace('aidlctestqjobs', 'unapproved')),
    (data) => (data.value[0].name = 'other-control-00'),
    (data) => (data.nextLink = 'https://outside.example.org/leak'),
    (data) => delete data.value,
  ]) {
    const { state, check } = fixture();
    state.inventory = (data) => {
      alter(data);
      return Response.json(data);
    };
    await assert.rejects(check(), /Quorum queue/);
    assert.equal(state.calls.length, 1);
    assert.deepEqual(state.logs, []);
  }
});

test('blocks queue work seen at either boundary, including messages arriving during a status scan', async () => {
  for (const path of [
    '/quorumeditv1-workitems',
    '/quorumeditv1-control-00',
    '/quorumeditv1-control-15',
  ]) {
    for (const busyAt of [1, 2]) {
      const { state, check } = fixture(16);
      state.depth = (queue) => queueDepth(queue === path && state.inventories === busyAt ? 3 : 0);
      await assert.rejects(check(), /work remains/);
      assert.match(state.logs.join(' '), /"queued":3/);
      assert.doesNotMatch(state.logs.join(' '), /quorumeditv1|Bearer|queue.core|private-id/);
    }
  }
});

test('denied and ambiguous queue responses never count as zero', async () => {
  for (const failure of [
    { inventory: () => new Response(null, { status: 403 }) },
    { depth: () => new Response(null, { status: 404 }) },
    {
      depth: () =>
        new Response(null, {
          status: 302,
          headers: {
            location: 'https://outside.example.org',
            'x-ms-approximate-messages-count': '0',
          },
        }),
    },
    { depth: () => new Response(null) },
    ...['', '00', '-1', '0.0', '0, 0', '0x00', '1e-99', '9007199254740993'].map((value) => ({
      depth: () => queueDepth(value),
    })),
  ]) {
    const { state, check } = fixture();
    Object.assign(state, failure);
    await assert.rejects(check(), /Quorum queue/);
    assert.deepEqual(state.logs, []);
  }
});
