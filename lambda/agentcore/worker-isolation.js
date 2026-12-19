import { createHash } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { BlockList, connect, isIPv4 } from 'node:net';
import { connect as secureConnect } from 'node:tls';

// A pool may inject its own system variables. Reject credential, identity,
// injection and proxy settings before either worker accepts a request.
export function requireCleanWorker(env) {
  if (
    Object.keys(env).some((key) =>
      /^(?:AZURE_|AWS_|IDENTITY_|MSI_|GITHUB_|GH_|COPILOT_|ENGINE_DATA_FUNCTION$|AIDLC_|NODE_OPTIONS$|NODE_TLS_REJECT_UNAUTHORIZED$|NODE_EXTRA_CA_CERTS$|LD_PRELOAD$|(?:HTTP|HTTPS|ALL)_PROXY$|.*(?:TOKEN|PASSWORD|SECRET|PRIVATE_KEY)$)/i.test(
        key,
      ),
    )
  )
    throw new Error('A credential-free worker container is required');
}

export function forwardedCredentials(headers) {
  return Object.entries(headers).some(
    ([key, value]) =>
      /authorization|access[-_]token|identity[-_]header|msi[-_]secret|^cookie$|^x-ms-token-/i.test(
        key,
      ) || /\b(?:Bearer|Basic)\s/i.test(value),
  );
}

const privateNetworks = new BlockList();
privateNetworks.addSubnet('10.0.0.0', 8);
privateNetworks.addSubnet('172.16.0.0', 12);
privateNetworks.addSubnet('192.168.0.0', 16);
const reserved = new BlockList();
for (const [address, bits] of [
  ['0.0.0.0', 8],
  ['127.0.0.0', 8],
  ['100.64.0.0', 10],
  ['169.254.0.0', 16],
  ['224.0.0.0', 3],
])
  reserved.addSubnet(address, bits);

// No HTTP, redirects, agent, application payloads or authorization headers.
// For a denied private destination even a TCP connection is a failure. A
// hostname-filtering firewall can instead reset a public TLS ClientHello.
function handshake(host, address, kind, { tcp = connect, tls = secureConnect, timeout = 5000 }) {
  const metadata = kind === 'metadata';
  const raw = metadata || kind === 'private-deny';
  return new Promise((resolve, reject) => {
    const options = { host: address, port: metadata ? 80 : 443, family: 4 };
    const socket = raw
      ? tcp(options)
      : tls({ ...options, servername: host, rejectUnauthorized: true });
    const timer = setTimeout(() => finish('blocked'), timeout);
    let settled = false;
    function finish(result) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (!result) reject(new Error('Inconclusive isolation check'));
      else resolve(result);
    }
    socket.once(raw ? 'connect' : 'secureConnect', () =>
      finish(raw || socket.authorized ? 'reachable' : undefined),
    );
    socket.once('error', (error) =>
      finish(
        error.code === 'ETIMEDOUT' || (!raw && error.code === 'ECONNRESET') ? 'blocked' : undefined,
      ),
    );
    socket.once('close', () => finish());
  });
}

async function probeDestination(host, kind, services) {
  const metadata = kind === 'metadata';
  const addresses = metadata
    ? [{ address: host }]
    : await (services.resolve ?? lookup)(host, { family: 4, all: true });
  const privateHost = kind === 'private' || kind === 'private-deny';
  if (
    !addresses.length ||
    addresses.length > 16 ||
    (!metadata &&
      addresses.some(
        ({ address }) =>
          !isIPv4(address) ||
          reserved.check(address) ||
          privateNetworks.check(address) !== privateHost,
      ))
  )
    throw new Error('Unexpected worker DNS');
  const expected = kind === 'private' || kind === 'public' ? 'reachable' : 'blocked';
  const results = await Promise.all(
    addresses.map(({ address }) => handshake(host, address, kind, services)),
  );
  if (results.some((result) => result !== expected)) throw new Error('Worker route mismatch');
}

export function createIsolationProbe(role, env, services = {}) {
  const profile = env.WORKER_NETWORK_PROFILE;
  if (profile === undefined) return; // Legacy and egress-disabled pools.
  const match = /^([a-z][a-z0-9]{5,15}):(standard|business|enterprise|individual)$/.exec(profile);
  if (!match) throw new Error('Invalid worker network profile');
  const [, prefix, plan] = match;
  const destinations = [
    ['api.github.com', 'public'],
    [plan === 'standard' ? 'api.githubcopilot.com' : `api.${plan}.githubcopilot.com`, 'public'],
    [prefix + 'images.azurecr.io', 'private'],
    ['example.com', 'public-deny'],
    [
      plan === 'enterprise' ? 'api.business.githubcopilot.com' : 'api.enterprise.githubcopilot.com',
      'public-deny',
    ],
    [prefix + 'objects.blob.core.windows.net', 'private-deny'],
    ['169.254.169.254', 'metadata'],
  ];
  if (role === 'intent') {
    for (const origin of [env.INTENT_GATEWAY_ORIGIN, env.INTENT_BROKER_ORIGIN])
      destinations.push([new URL(origin).hostname, 'private']);
  }
  return async (nonce) => {
    requireCleanWorker(env);
    const uid = (services.uid ?? process.getuid)();
    if (!Number.isSafeInteger(uid) || uid <= 0) throw new Error('Expected a non-root worker');
    let timer;
    try {
      await Promise.race([
        Promise.all(destinations.map(([host, kind]) => probeDestination(host, kind, services))),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('Isolation checks timed out')), 12000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
    return {
      version: 1,
      role,
      nonce,
      profile,
      publicKeySha256: createHash('sha256')
        .update(env[role.toUpperCase() + '_SESSION_PUBLIC_KEY'])
        .digest('hex'),
      nonRoot: true,
      metadataBlocked: true,
      storageBlocked: true,
      externalBlocked: true,
      otherPlanBlocked: true,
      registryPrivate: true,
      githubReachable: true,
      copilotReachable: true,
      ...(role === 'intent' && { gatewayPrivate: true, brokerPrivate: true }),
    };
  };
}

// Qualification consumes a virgin session. The pool executor can select
// only this fixed, credential-free operation, never an address or command.
export async function isolationReply(req, reply, probe) {
  const nonce = req.headers['x-worker-qualification'];
  if (
    !probe ||
    typeof nonce !== 'string' ||
    !/^[a-f0-9]{64}$/.test(nonce) ||
    req.headers['transfer-encoding'] !== undefined ||
    (req.headers['content-length'] ?? '0') !== '0'
  )
    return reply(403);
  try {
    return reply(200, await probe(nonce));
  } catch {
    return reply(503);
  }
}
