import { randomUUID } from 'node:crypto';
import { readHttpJson } from '../shared/platform/http.js';
import { isQuorumPoolOrigin } from '../shared/platform/azure/quorum-configuration.js';
import {
  boundedQuorumResult,
  isPinnedQuorumModel,
  isQuorumPrompt,
} from '../shared/platform/quorum-model.js';
import { quorumSessionBodyLimit, quorumSessionProof } from '../shared/platform/quorum-session.js';
import { normalizeCopilotLease } from '../shared/platform/copilot-lease.js';

async function readSessionResponse(response, limit) {
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new Error('Quorum session unavailable');
  }
  return readHttpJson(response, limit);
}

// Only the private broker holds the pool credential and signing capability.
// The dispatch claim has already been consumed. Never retry a worker request.
export function createAzureQuorumRunner({ poolOrigin, credential, sign, fetcher = fetch }) {
  if (!isQuorumPoolOrigin(poolOrigin) || !credential?.getToken || typeof sign !== 'function')
    throw new TypeError('A dedicated Quorum session pool, identity and signer are required');

  return async ({ lease, model, prompt, timeoutMs, signal }) => {
    try {
      signal.throwIfAborted();
      if (
        !Number.isSafeInteger(timeoutMs) ||
        timeoutMs < 1 ||
        timeoutMs > 300_000 ||
        !isPinnedQuorumModel(model) ||
        !isQuorumPrompt(prompt)
      )
        return { ok: false };
      const user = normalizeCopilotLease(lease);
      const now = Date.now();
      const deadline = Math.min(user.expiresAt, now + timeoutMs);
      if (deadline <= now) return { ok: false };
      const stop = AbortSignal.any([signal, AbortSignal.timeout(deadline - now)]);
      const body = Buffer.from(
        JSON.stringify({
          model,
          prompt,
          lease: { ...user, expiresAt: deadline },
        }),
      );
      if (body.length > quorumSessionBodyLimit) return { ok: false };
      const access = await credential.getToken('https://dynamicsessions.io/.default', {
        abortSignal: stop,
      });
      if (!access?.token || stop.aborted || Date.now() >= deadline) return { ok: false };
      const id = randomUUID();
      const post = (path, abort, headers, data) => {
        abort.throwIfAborted();
        const url = new URL(path, poolOrigin);
        url.searchParams.set('identifier', id);
        return fetcher(url.href, {
          method: 'POST',
          redirect: 'error',
          cache: 'no-store',
          signal: abort,
          headers: { Authorization: 'Bearer ' + access.token, ...headers },
          body: data,
        });
      };
      let result, closed;
      try {
        const { challenge } = await readSessionResponse(
          await post('/quorum/challenge', stop),
          1024,
        );
        stop.throwIfAborted();
        const signature = await sign(quorumSessionProof(challenge, body), { abortSignal: stop });
        if (Date.now() >= deadline) return { ok: false };
        const response = await post(
          '/quorum/run',
          stop,
          {
            'Content-Type': 'application/json',
            'X-Quorum-Signature': Buffer.from(signature).toString('base64url'),
          },
          body,
        );
        result = boundedQuorumResult(await readSessionResponse(response, 2 * 1024 * 1024));
      } finally {
        // Cancellation must not cancel teardown. A lost response may still
        // have allocated a session. Pool expiry is the final backstop.
        closed = await post(
          '/.management/stopSession?api-version=2025-02-02-preview',
          AbortSignal.timeout(5000),
        );
        await closed.body?.cancel();
      }
      if (
        !closed.ok ||
        stop.aborted ||
        Date.now() >= deadline ||
        result.text?.includes(user.material.value) ||
        result.text?.includes(access.token)
      )
        return { ok: false };
      return result;
    } catch {
      return { ok: false };
    }
  };
}
