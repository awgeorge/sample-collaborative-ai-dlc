import { forwardedCredentials, isolationReply } from './worker-isolation.js';
import { randomBytes, verify } from 'node:crypto';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { requireFields } from '../shared/platform/contracts.js';
import { readHttpBytes } from '../shared/platform/http.js';
import { quorumSessionBodyLimit, quorumSessionProof } from '../shared/platform/quorum-session.js';
import { runQuorumCopilot } from './cli/quorum-copilot.js';

// A custom-container session has one worker process and one signing challenge.
// Only the trusted host can sign. The worker holds a public verification key.
export function createQuorumWorker({ verificationKey, command, root, isolation }) {
  if (
    verificationKey?.type !== 'public' ||
    verificationKey.asymmetricKeyType !== 'ec' ||
    verificationKey.asymmetricKeyDetails.namedCurve !== 'prime256v1'
  )
    throw new TypeError('A pinned Quorum P-256 public key is required');

  let challenge;
  let spent = false;
  return createServer({ requestTimeout: 30000, headersTimeout: 10000 }, async (req, res) => {
    const reply = (status, value) => {
      res.writeHead(status, {
        'Cache-Control': 'no-store',
        'Content-Type': 'application/json',
        Connection: 'close',
      });
      res.end(JSON.stringify(value));
    };
    const route = req.url.split('?')[0];
    if (req.method === 'GET' && route === '/health') return reply(204);
    if (req.method !== 'POST') return reply(404);
    // The management plane must strip its own credentials before forwarding.
    // Fail closed on the empty probe, before the host sends any user material.
    if (forwardedCredentials(req.headers)) {
      spent = true;
      return reply(403);
    }
    if (spent) return reply(409);
    if (route === '/quorum/isolation') {
      spent = true;
      if (challenge) return reply(409);
      return isolationReply(req, reply, isolation);
    }
    if (route === '/quorum/challenge') {
      if (challenge) return reply(409);
      challenge = randomBytes(32).toString('base64url');
      return reply(200, { challenge });
    }
    if (route !== '/quorum/run') return reply(404);
    if (!challenge) return reply(403);
    // Consume before the first await, including on an invalid or interrupted request.
    spent = true;
    const controller = new AbortController();
    res.once('close', () => controller.abort());
    try {
      const signature = req.headers['x-quorum-signature'];
      if (typeof signature !== 'string' || req.headers['content-type'] !== 'application/json')
        return reply(403);
      const bytes = await readHttpBytes({ body: Readable.toWeb(req) }, quorumSessionBodyLimit);
      if (
        !verify(
          'sha256',
          quorumSessionProof(challenge, bytes),
          verificationKey,
          Buffer.from(signature, 'base64url'),
        )
      )
        return reply(403);
      const input = JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(bytes));
      requireFields(input, ['model', 'prompt', 'lease']);
      const result = await runQuorumCopilot({
        command,
        root,
        pathValue: '/usr/local/bin:/usr/bin:/bin',
        model: input.model,
        prompt: input.prompt,
        lease: input.lease,
        signal: controller.signal,
      });
      return reply(200, result);
    } catch {
      return reply(400);
    }
  });
}
