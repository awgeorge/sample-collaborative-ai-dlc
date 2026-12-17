import { createHash } from 'node:crypto';

// Bind the exact bytes to a single disposable worker. Key Vault only needs
// the domain, fresh challenge and digest, never the lease or document.
export function quorumSessionProof(challenge, body) {
  if (typeof challenge !== 'string' || !/^[\w-]{43}$/.test(challenge))
    throw new TypeError('Invalid Quorum session challenge');
  const digest = createHash('sha256').update(body).digest('hex');
  return Buffer.from(['aidlc.quorum.session.v1', challenge, digest].join('\n'));
}

export const quorumSessionBodyLimit = 4 * 1024 * 1024;
