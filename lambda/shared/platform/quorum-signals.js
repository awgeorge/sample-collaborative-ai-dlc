import { createHash } from 'node:crypto';
import { requireFields, requireIdentifier } from './contracts.js';

const fields = ['projectId', 'intentId', 'editId', 'runId'];

export function quorumScope(input) {
  requireFields(input, fields);
  return Object.fromEntries(fields.map((key) => [key, requireIdentifier(input[key], key)]));
}

export function quorumSignal(scope, action) {
  const payload = quorumScope(scope);
  if (action !== 'requested' && action !== 'decided') throw new TypeError('Invalid Quorum signal');
  return {
    id: `quorum:${payload.editId}:${action}`,
    name: `quorum-edit-${action}`,
    executionId: payload.intentId,
    runId: payload.runId,
    payload,
  };
}

export function parseQuorumSignal({ id, name, executionId, runId, payload }) {
  if (name !== 'quorum-edit-requested' && name !== 'quorum-edit-decided') return null;
  const action = name === 'quorum-edit-requested' ? 'requested' : 'decided';
  const expected = quorumSignal(payload, action);
  if (id !== expected.id || executionId !== expected.executionId || runId !== expected.runId)
    return null;
  return { scope: expected.payload, action };
}

export function quorumDispatchKey({ scope, phase, artifactId, attempt }) {
  return createHash('sha256')
    .update(JSON.stringify([scope.runId, scope.editId, phase, artifactId, attempt]))
    .digest('hex');
}
