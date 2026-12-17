import assert from 'node:assert/strict';
import test from 'node:test';
import { withVerifiedDrain } from '../quorum-drain.mjs';
import { drainBinding } from './helpers/quorum-restore.mjs';

const source = {
  prefix: 'aidlctest',
  subscription_id: '11111111-1111-1111-1111-111111111111',
  tenant_id: '22222222-2222-2222-2222-222222222222',
  client_id: '33333333-3333-3333-3333-333333333333',
  pool_origin: 'https://source.fixture.region.azurecontainerapps.io',
};
const target = { pool_origin: 'https://target.fixture.region.azurecontainerapps.io' };
const verifier = drainBinding(source);
function fixture() {
  const state = { counts: { edits: 0, signals: 0, dispatches: 0 }, logs: [], calls: [] };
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
    assert.equal(state.calls.length, 4);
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
    assert.equal(state.calls.length, 3);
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
    options.env.QUORUM_DRAIN_BINDING = JSON.stringify({ ...verifier, ...change });
    await assert.rejects(check(), /drain binding/);
    assert.deepEqual(state.calls, []);
  }
});
