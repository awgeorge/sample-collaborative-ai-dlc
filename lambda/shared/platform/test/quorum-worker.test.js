import { generateKeyPairSync } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createQuorumWorker } from '../../../agentcore/quorum-worker.js';
import { quorumSessionProof } from '../quorum-session.js';
import { localQuorumWorker, workerRequest } from './quorum-worker-fixture.js';

let worker;
beforeEach(async () => {
  worker = await localQuorumWorker();
});
afterEach(() => worker.close());
const post = (route, init) => fetch(worker.url + '/quorum/' + route, { method: 'POST', ...init });
async function signed(input = workerRequest()) {
  const { challenge } = await (await post('challenge')).json();
  const body = JSON.stringify(input);
  const signature = await worker.sign(quorumSessionProof(challenge, body));
  return {
    body,
    headers: {
      'content-type': 'application/json',
      'x-quorum-signature': signature.toString('base64url'),
    },
  };
}

it('requires a P-256 public key and a fresh challenge', async () => {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  expect(() => createQuorumWorker({ verificationKey: privateKey })).toThrow(/public key/);
  expect((await fetch(worker.url + '/health')).status).toBe(204);
  expect((await post('run')).status).toBe(403);
  expect((await post('other')).status).toBe(404);
});

it.each(['authorization', 'x-forwarded-authorization', 'x-ms-token-aad-access-token', 'x-other'])(
  'refuses sessions with forwarded management credentials in %s before receiving user material',
  async (header) => {
    expect((await post('challenge', { headers: { [header]: 'Bearer fake' } })).status).toBe(403);
    expect((await post('challenge')).status).toBe(409);
    expect(await worker.files()).toEqual(['fake.cjs']);
  },
);

it('consumes the challenge once before concurrent requests can launch a second call', async () => {
  const request = await signed();
  expect((await post('challenge')).status).toBe(409);
  const results = await Promise.all([post('run', request), post('run', request)]);
  expect(results.map((r) => r.status).toSorted()).toEqual([200, 409]);
  expect(await results.find((r) => r.ok).json()).toEqual({ ok: true, text: '{"items":[]}' });
  expect((await post('run', request)).status).toBe(409);
  expect(await worker.files()).toEqual(['fake.cjs']);
});

it('rejects changed bytes and consumes the failed attempt', async () => {
  const request = await signed();
  const response = await post('run', { ...request, body: request.body + ' ' });
  expect(response.status).toBe(403);
  expect(await response.text()).toBe('');
  expect((await post('run', request)).status).toBe(409);
});

it('rejects a signature for a different challenge from the trusted signer', async () => {
  const request = await signed();
  const wrong = await worker.sign(quorumSessionProof('A'.repeat(43), request.body));
  request.headers['x-quorum-signature'] = wrong.toString('base64url');
  expect((await post('run', request)).status).toBe(403);
});

it('rejects attempts to supply execution settings even when signed', async () => {
  const request = await signed({ ...workerRequest(), command: '/untrusted' });
  expect((await post('run', request)).status).toBe(400);
});

it('cancels a running turn when the session caller disconnects', async () => {
  const request = await signed({ ...workerRequest(), prompt: 'hang' });
  const controller = new AbortController();
  const response = post('run', { ...request, signal: controller.signal });
  await vi.waitFor(async () => expect(await worker.files()).toHaveLength(2));
  controller.abort();
  await expect(response).rejects.toMatchObject({ name: 'AbortError' });
  await vi.waitFor(async () => expect(await worker.files()).toEqual(['fake.cjs']));
});
