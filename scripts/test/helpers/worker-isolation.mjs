import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { createIsolationProbe } from '../../../lambda/agentcore/worker-isolation.js';
import { createQuorumWorker } from '../../../lambda/agentcore/quorum-worker.js';
import { createIntentWorker } from '../../../lambda/agentcore/intent-worker.js';
import { hostedIntentEndpoints } from '../../../lambda/shared/platform/azure/intent-routes.js';

const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
export const encodedKey = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');

// DNS, TCP and TLS are entirely simulated. No socket leaves loopback.
export function network(plan = 'business') {
  const requests = [];
  const names = new Map();
  const profile = {
    uid: () => 1000,
    async resolve(name) {
      const priv =
        name.endsWith('.azurecr.io') ||
        name.endsWith('.azurewebsites.net') ||
        name.endsWith('.blob.core.windows.net');
      const address = (priv ? '10.0.0.' : '192.0.2.') + (names.size + 1);
      names.set(address, name);
      return [{ address }];
    },
    tcp: (options) => mockSocket(options, 'connect'),
    tls: (options) => mockSocket(options, 'secureConnect'),
  };
  function mockSocket(options, event) {
    const name = names.get(options.host) ?? 'metadata';
    requests.push(name);
    const socket = new EventEmitter();
    socket.destroy = () => socket.emit('close');
    const api = plan === 'standard' ? 'api.githubcopilot.com' : `api.${plan}.githubcopilot.com`;
    const allowed = [
      api,
      'api.github.com',
      'aidlctestimages.azurecr.io',
      'gateway.azurewebsites.net',
      'broker.azurewebsites.net',
    ].includes(name);
    if (event === 'connect') {
      assert.deepEqual(options, {
        host: options.host,
        port: name === 'metadata' ? 80 : 443,
        family: 4,
      });
      if (name === 'metadata') assert.equal(options.host, '169.254.169.254');
    } else {
      assert.equal(options.servername, name);
      assert.equal(options.rejectUnauthorized, true);
      assert.equal(options.port, 443);
      socket.authorized = true;
    }
    queueMicrotask(() => {
      const result =
        profile.override?.(name) ??
        (allowed ? 'connected' : event === 'connect' ? 'ETIMEDOUT' : 'ECONNRESET');
      if (result === 'connected') socket.emit(event);
      else
        socket.emit(
          'error',
          Object.assign(new Error('sensitive network detail'), { code: result }),
        );
    });
    return socket;
  }
  return { requests, profile };
}

export async function disposableWorker(t, role, plan = 'business') {
  const { requests, profile } = network(plan);
  const env = {
    WORKER_NETWORK_PROFILE: 'aidlctest:' + plan,
    [role.toUpperCase() + '_SESSION_PUBLIC_KEY']: encodedKey,
    INTENT_GATEWAY_ORIGIN: 'https://gateway.azurewebsites.net',
    INTENT_BROKER_ORIGIN: 'https://broker.azurewebsites.net',
  };
  const options = {
    verificationKey: publicKey,
    isolation: createIsolationProbe(role, env, profile),
  };
  const server =
    role === 'intent'
      ? createIntentWorker({
          ...options,
          ...hostedIntentEndpoints(env),
          runtimeVersion: 'a'.repeat(64),
          copilotCommand: '/unused',
        })
      : createQuorumWorker({ ...options, command: '/unused' });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const post = (path, init = {}) =>
    fetch(origin + '/' + role + '/' + path, { method: 'POST', ...init });
  return { post, requests, profile, env };
}

// Model the session plane stripping its own authorization and forwarding
// the empty probe to a real one-shot HTTP worker on loopback.
export function isolationPool(t, role, options) {
  const fallback = options.fetcher;
  const origin = options.binding.pool_origin;
  const sessions = new Map();
  const observed = { probes: 0, stops: 0, sessions };
  options.fetcher = async (url, init) => {
    const target = new URL(url);
    if (origin !== target.origin || target.pathname === '/.management/listSessions')
      return fallback(url, init);
    const id = target.searchParams.get('identifier');
    assert.match(id, /^[0-9a-f-]{36}$/);
    assert.equal(init.method, 'POST');
    assert.equal(init.redirect, 'error');
    assert.equal(init.cache, 'no-store');
    assert.equal(init.body, undefined);
    assert.equal(
      init.headers.Authorization,
      'Bearer ' + (role === 'intent' ? 'https://dynamicsessions.io/.default' : 'drain-fixture'),
    );
    if (target.pathname === '/' + role + '/isolation') {
      observed.probes++;
      assert.ok(!sessions.has(id));
      const worker = await disposableWorker(t, role);
      sessions.set(id, { worker, signal: init.signal });
      const headers = { ...init.headers };
      if (!observed.forwarded) delete headers.Authorization;
      const response = await worker.post('isolation', { headers });
      if (observed.lost) throw new Error('private-session-' + id);
      if (observed.override)
        return Response.json({ ...(await response.json()), ...observed.override });
      return response;
    }
    const { worker, signal } = sessions.get(id);
    if (target.pathname === '/' + role + '/challenge') {
      if (observed.reusable) return Response.json({});
      return worker.post('challenge');
    }
    assert.equal(target.pathname, '/.management/stopSession');
    assert.equal(target.searchParams.get('api-version'), '2025-02-02-preview');
    assert.notEqual(signal, init.signal);
    observed.stops++;
    sessions.delete(id);
    observed.stopped?.();
    return new Response(null, { status: observed.stopFailure ? 503 : 204 });
  };
  return observed;
}
