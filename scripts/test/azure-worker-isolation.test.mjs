import assert from 'node:assert/strict';
import { hash, randomBytes } from 'node:crypto';
import test from 'node:test';
import {
  createIsolationProbe,
  requireCleanWorker,
} from '../../lambda/agentcore/worker-isolation.js';
import { disposableWorker, encodedKey } from './helpers/worker-isolation.mjs';

const nonce = randomBytes(32).toString('hex');
const headers = { 'x-worker-qualification': nonce };

for (const role of ['intent', 'quorum']) {
  test(role + ' consumes a fresh session once for credential-free probes only', async (t) => {
    const { post, requests } = await disposableWorker(t, role);
    const responses = await Promise.all([
      post('isolation', { headers }),
      post('isolation', { headers }),
    ]);
    assert.equal(responses.filter((response) => response.status === 200).length, 1);
    const result = await responses.find((response) => response.ok).json();
    assert.equal(result.nonce, nonce);
    assert.equal(result.role, role);
    assert.equal(result.publicKeySha256, hash('sha256', encodedKey));
    assert.equal(result.nonRoot, true);
    assert.equal(requests.length, role === 'intent' ? 9 : 7);
    assert.ok(requests.includes('metadata'));
    assert.ok(requests.includes('api.business.githubcopilot.com'));
    assert.equal(requests.includes('gateway.azurewebsites.net'), role === 'intent');
    assert.equal((await post('challenge')).ok, false);
    assert.equal((await post(role === 'intent' ? 'start' : 'run')).ok, false);
  });

  test(
    role + ' refuses forwarded credentials, bodies and sessions reserved for work',
    async (t) => {
      for (const init of [
        { headers: { ...headers, 'x-forwarded-authorization': 'opaque' } },
        { headers: { ...headers, 'x-extra': 'Bearer private' } },
        { headers, body: '{"target":"private"}' },
        { headers: {} },
      ]) {
        const { post, requests } = await disposableWorker(t, role);
        assert.equal((await post('isolation', init)).status, 403);
        assert.equal((await post('challenge')).ok, false);
        assert.deepEqual(requests, []);
      }
      const { post, requests } = await disposableWorker(t, role);
      assert.equal((await post('challenge')).status, 200);
      assert.equal((await post('isolation', { headers })).status, 409);
      assert.deepEqual(requests, []);
    },
  );
}

test('disallowed connectivity, missing grants and ambiguous DNS or TLS results never produce evidence', async (t) => {
  for (const [name, outcome] of [
    ['metadata', 'connected'],
    ['aidlctestobjects.blob.core.windows.net', 'connected'],
    ['api.enterprise.githubcopilot.com', 'connected'],
    ['example.com', 'connected'],
    ['api.github.com', 'ETIMEDOUT'],
    ['api.business.githubcopilot.com', 'ECONNRESET'],
    ['example.com', 'CERT_HAS_EXPIRED'],
    ['metadata', 'ECONNREFUSED'],
    ['gateway.azurewebsites.net', 'ENETUNREACH'],
    ['broker.azurewebsites.net', 'ETIMEDOUT'],
  ]) {
    const { post, profile } = await disposableWorker(t, 'intent');
    profile.override = (target) => (name === target ? outcome : undefined);
    const result = await post('isolation', { headers });
    assert.equal(result.status, 503, name);
    assert.equal(await result.text(), '');
  }
  for (const address of ['127.0.0.1', '10.20.0.1', '::1', '169.254.169.254', null]) {
    const { post, profile } = await disposableWorker(t, 'quorum');
    const resolve = profile.resolve;
    profile.resolve = async (name) =>
      name === 'example.com'
        ? address
          ? [...(await resolve(name)), { address }]
          : []
        : resolve(name);
    assert.equal((await post('isolation', { headers })).status, 503);
  }
});

test('only fixed restricted profiles and non-root, clean workers may qualify', async (t) => {
  assert.equal(createIsolationProbe('quorum', {}), undefined);
  for (const input of ['aidlctest:disabled', 'user@test:standard', 'aidlctest:other'])
    assert.throws(() => createIsolationProbe('quorum', { WORKER_NETWORK_PROFILE: input }));
  for (const key of [
    'MSI_ENDPOINT',
    'IDENTITY_HEADER',
    'HTTPS_PROXY',
    'azure_client_secret',
    'AWS_ACCESS_KEY_ID',
    'GH_TOKEN',
  ])
    assert.throws(() => requireCleanWorker({ [key]: 'private' }), /credential-free/);
  for (const plan of ['individual', 'enterprise', 'standard']) {
    const { post } = await disposableWorker(t, 'quorum', plan);
    assert.equal((await post('isolation', { headers })).status, 200);
  }
  const { post, profile, requests } = await disposableWorker(t, 'quorum');
  profile.uid = () => 0;
  assert.equal((await post('isolation', { headers })).status, 503);
  assert.deepEqual(requests, []);
});
