import { once } from 'node:events';
import { createServer } from 'node:http';
import * as durable from 'durable-functions';
import { expect, it, vi } from 'vitest';
import { createQuorumWorkflow, quorumInstanceId } from '../../../azure-api/quorum-client.js';
import { quorumSignal } from '../quorum-signals.js';

const scope = { projectId: 'project', intentId: 'intent', editId: 'edit', runId: 'run' };
const request = quorumSignal(scope, 'PLANNING');
const decision = quorumSignal(scope, 'APPLYING');
const instanceId = quorumInstanceId(scope);
const running = { instanceId, name: 'quorum-edit-v1', input: scope, runtimeStatus: 'Running' };

it('reconciles a lost start acknowledgement and sends only a wake-up through the Durable SDK', async () => {
  const writes = [];
  let status;
  const server = createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'GET') {
      if (!status || req.url !== '/instances/' + instanceId + '?showInput=true') {
        res.writeHead(404).end();
      } else res.end(JSON.stringify(status));
      return;
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    writes.push([req.url, JSON.parse(body)]);
    if (!status) {
      const now = new Date().toISOString();
      status = { ...running, createdTime: now, lastUpdatedTime: now, output: null };
      res.writeHead(503).end();
    } else if (writes.length === 2) res.writeHead(202).end();
    else {
      status.runtimeStatus = 'Terminated';
      res.writeHead(410).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    vi.stubEnv('NO_PROXY', '127.0.0.1');
    const binding = durable.input.durableClient();
    const rpcBaseUrl = 'http://127.0.0.1:' + server.address().port + '/';
    const client = durable.getClient({
      options: { extraInputs: [binding] },
      extraInputs: new Map([
        [binding, { rpcBaseUrl, taskHubName: 'local', creationUrls: {}, managementUrls: {} }],
      ]),
    });
    const readQuorumEdit = vi.fn().mockResolvedValue({ state: 'PLANNING' });
    const { signal } = createQuorumWorkflow({ client, activities: { readQuorumEdit } });
    await expect(signal(request)).rejects.toThrow();
    await expect(signal(request)).resolves.toEqual({ accepted: true });
    readQuorumEdit.mockResolvedValue({ state: 'APPLYING' });
    await expect(signal(decision)).resolves.toEqual({ accepted: true });
    expect(writes).toEqual([
      ['/orchestrators/quorum-edit-v1/' + instanceId, scope],
      ['/instances/' + instanceId + '/raiseEvent/quorum-edit-decided', { id: decision.id }],
    ]);
    // The SDK resolves both HTTP 202 and 410. In the second case an active
    // edit has lost its listener and must keep its outbox record.
    await expect(signal(decision)).resolves.toEqual({ accepted: false });
  } finally {
    vi.unstubAllEnvs();
    server.close();
    await once(server, 'close');
  }
});

function listener(status, state = 'APPLYING') {
  const client = {
    getStatus: vi.fn().mockResolvedValue(status),
    startNew: vi.fn().mockResolvedValue(instanceId),
    raiseEvent: vi.fn(),
  };
  const activities = { readQuorumEdit: vi.fn().mockResolvedValue({ state }) };
  return { client, activities, ...createQuorumWorkflow({ client, activities }) };
}

it.each([
  { name: 'some-other-workflow' },
  { instanceId: 'different' },
  { input: { ...scope, runId: 'different' } },
  { runtimeStatus: 'Failed' },
  { runtimeStatus: 'Pending' },
  { runtimeStatus: 'Suspended' },
  { runtimeStatus: 'Completed' },
])(
  'retains decisions for retry without replacing an incompatible instance %j',
  async (override) => {
    const { signal, client } = listener({ ...running, ...override });
    await expect(signal(decision)).resolves.toEqual({ accepted: false });
    expect(client.startNew).not.toHaveBeenCalled();
    expect(client.raiseEvent).not.toHaveBeenCalled();
  },
);

it('can resume from a decision before a start and never revives a terminal edit', async () => {
  const { signal, client } = listener(null);
  expect(await signal(decision)).toEqual({ accepted: true });
  expect(client.startNew).toHaveBeenCalledWith('quorum-edit-v1', { input: scope, instanceId });
  client.startNew.mockResolvedValueOnce('different');
  expect(await signal(request)).toEqual({ accepted: false });
  const closed = listener(null, 'REJECTED');
  expect(await closed.signal(decision)).toEqual({ accepted: true });
  expect(closed.client.startNew).not.toHaveBeenCalled();
  const rejection = listener(running, 'REJECTED');
  expect(await rejection.signal(decision)).toEqual({ accepted: true });
  expect(rejection.client.raiseEvent).toHaveBeenCalledOnce();
});

it('rejects unrelated envelopes and verifies ownership before accessing Durable Functions', async () => {
  const { signal, client, activities } = listener(running);
  for (const change of [
    { id: 'wrong' },
    { name: 'human-task-answered' },
    { runId: 'stale' },
    { executionId: 'other' },
  ])
    expect(await signal({ ...request, ...change })).toEqual({ accepted: false });
  await expect(signal({ ...decision, payload: { ...scope, rewrites: [] } })).rejects.toMatchObject({
    code: 'UNSUPPORTED_FIELD',
  });
  expect(activities.readQuorumEdit).not.toHaveBeenCalled();
  activities.readQuorumEdit.mockRejectedValueOnce(new Error('Stale binding'));
  await expect(signal(request)).rejects.toThrow('Stale binding');
  expect(client.getStatus).not.toHaveBeenCalled();
  client.getStatus.mockRejectedValueOnce(new Error('Proxy HTTP 404 response.'));
  await expect(signal(request)).rejects.toThrow('Proxy');
  expect(client.startNew).not.toHaveBeenCalled();
  expect(quorumInstanceId({ ...scope, runId: 'different' })).not.toBe(instanceId);
});

it('settles a fast completion only after checking the persisted edit again', async () => {
  const { signal, client, activities } = listener(running);
  const completed = { ...running, runtimeStatus: 'Completed' };
  client.getStatus.mockResolvedValueOnce(running).mockResolvedValueOnce(completed);
  activities.readQuorumEdit
    .mockResolvedValueOnce({ state: 'APPLYING' })
    .mockResolvedValueOnce({ state: 'SUCCEEDED' });
  expect(await signal(decision)).toEqual({ accepted: true });
  expect(activities.readQuorumEdit).toHaveBeenCalledTimes(2);
  client.getStatus.mockResolvedValueOnce(running).mockResolvedValueOnce(null);
  expect(await signal(decision)).toEqual({ accepted: false });
});
