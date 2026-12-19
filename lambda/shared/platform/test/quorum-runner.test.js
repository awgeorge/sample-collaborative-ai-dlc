import { expect, it, vi } from 'vitest';
import { createAzureQuorumRunner } from '../../../azure-broker/quorum-runner.js';
import { workerRequest } from './quorum-worker-fixture.js';

const poolOrigin = 'https://quorum.environment.region.azurecontainerapps.io';
const invoke = (options) => ({
  ...workerRequest(),
  signal: new AbortController().signal,
  timeoutMs: 10000,
  ...options,
});
const success = { ok: true, text: 'done' };

function runner({ onChallenge, onRun, onStop, onSign } = {}) {
  const calls = [];
  const credential = { getToken: vi.fn(async () => ({ token: 'fixturePool' })) };
  const sign = vi.fn(onSign ?? (async () => Buffer.from('signature')));
  const run = createAzureQuorumRunner({
    poolOrigin,
    credential,
    sign,
    fetcher: async (url, options) => {
      const target = new URL(url);
      calls.push({ target, ...options });
      if (target.pathname === '/quorum/challenge')
        return onChallenge ? onChallenge(options) : Response.json({ challenge: 'z'.repeat(43) });
      if (target.pathname === '/quorum/run') return onRun ? onRun(options) : Response.json(success);
      if (target.pathname === '/.management/stopSession')
        return onStop ? onStop(options) : new Response('stopped');
      throw new Error('Unexpected session request');
    },
  });
  return { run, calls, sign, credential };
}

it('uses one fresh session per invocation and transmits only the bounded user lease, model and prompt', async () => {
  const f = runner();
  const input = invoke({ idempotencyKey: 'stable', claimId: 'private-claim' });
  input.lease.material.other = 'private-field';
  await expect(f.run(input)).resolves.toEqual(success);
  expect(f.calls.map(({ target }) => target.pathname)).toEqual([
    '/quorum/challenge',
    '/quorum/run',
    '/.management/stopSession',
  ]);
  const [probe, turn, stop] = f.calls;
  const id = probe.target.searchParams.get('identifier');
  expect(id).toMatch(/^[0-9a-f-]{36}$/);
  for (const call of f.calls) {
    expect(call.target.origin).toBe(poolOrigin);
    expect(call.target.searchParams.get('identifier')).toBe(id);
    expect(call.target.href).not.toMatch(/fixture|stable|private/);
    expect(call).toMatchObject({
      method: 'POST',
      redirect: 'error',
      cache: 'no-store',
      headers: { Authorization: 'Bearer fixturePool' },
    });
  }
  expect(f.credential.getToken).toHaveBeenCalledWith(
    'https://dynamicsessions.io/.default',
    expect.any(Object),
  );
  expect(probe.body).toBeUndefined();
  expect(stop.body).toBeUndefined();
  expect(stop.target.searchParams.get('api-version')).toBe('2025-02-02-preview');
  const payload = JSON.parse(turn.body);
  expect(Object.keys(payload).toSorted()).toEqual(['lease', 'model', 'prompt']);
  expect(payload.lease.material).toEqual(workerRequest().lease.material);
  expect(payload.lease.expiresAt).toBeLessThan(input.lease.expiresAt);
  expect(f.sign.mock.calls[0][0].toString()).not.toMatch(/gho_|private|fixturePool|test/);
  expect(await f.run(input)).toEqual(success);
  expect(f.calls[3].target.searchParams.get('identifier')).not.toBe(id);
});

it('rejects invalid leases, models and cancellation before accessing a pool', async () => {
  const f = runner();
  for (const change of [
    { signal: AbortSignal.abort() },
    { timeoutMs: 300001 },
    { model: 'auto' },
    { lease: { ...workerRequest().lease, expiresAt: Date.now() } },
    { lease: { ...workerRequest().lease, renewal: { grant: 'other' } } },
  ])
    expect(await f.run(invoke(change))).toEqual({ ok: false });
  expect(f.credential.getToken).not.toHaveBeenCalled();
  expect(f.calls).toEqual([]);
});

it.each([
  ['denied challenge', { onChallenge: () => new Response(null, { status: 403 }) }],
  [
    'lost challenge',
    {
      onChallenge: () => {
        throw new Error('private');
      },
    },
  ],
  ['invalid challenge', { onChallenge: () => Response.json({ challenge: 'wrong' }) }],
  [
    'signer failure',
    {
      onSign: () => {
        throw new Error('private');
      },
    },
  ],
])('sends no user material and attempts cleanup after %s', async (_name, options) => {
  const f = runner(options);
  expect(await f.run(invoke())).toEqual({ ok: false });
  expect(f.calls.map(({ target }) => target.pathname)).toEqual([
    '/quorum/challenge',
    '/.management/stopSession',
  ]);
  expect(f.calls.every((call) => !call.body)).toBe(true);
});

it.each([
  [
    'transport failure',
    {
      onRun: () => {
        throw new Error('gho_fixtureOnly');
      },
    },
  ],
  ['cleanup failure', { onStop: () => new Response(null, { status: 500 }) }],
  [
    'oversize response',
    { onRun: () => Response.json({ ...success, text: 'x'.repeat(3 * 1024 * 1024) }) },
  ],
  ['pool token reflection', { onRun: () => Response.json({ ...success, text: 'fixturePool' }) }],
  [
    'user token reflection',
    { onRun: () => Response.json({ ...success, text: 'gho_fixtureOnly' }) },
  ],
])('fails closed on %s without repeating a turn', async (_name, options) => {
  const f = runner(options);
  expect(await f.run(invoke())).toEqual({ ok: false });
  expect(f.calls.map(({ target }) => target.pathname)).toEqual([
    '/quorum/challenge',
    '/quorum/run',
    '/.management/stopSession',
  ]);
});

it('stops with an independent budget when the caller cancels a turn', async () => {
  const controller = new AbortController();
  const f = runner({
    onRun: () => {
      controller.abort();
      return Response.json(success);
    },
  });
  expect(await f.run(invoke({ signal: controller.signal }))).toEqual({ ok: false });
  expect(f.calls[1].signal.aborted).toBe(true);
  expect(f.calls[2].target.pathname).toBe('/.management/stopSession');
  expect(f.calls[2].signal.aborted).toBe(false);
});

it('honors the timeout while signing and never starts a late turn', async () => {
  const f = runner({
    onSign: async (_proof, { abortSignal }) => {
      await new Promise((resolve) =>
        abortSignal.addEventListener('abort', resolve, { once: true }),
      );
      return Buffer.from('late');
    },
  });
  expect(await f.run(invoke({ timeoutMs: 60 }))).toEqual({ ok: false });
  expect(f.calls.map(({ target }) => target.pathname)).toEqual([
    '/quorum/challenge',
    '/.management/stopSession',
  ]);
});
