import { requireFields, requireIdentifier } from './contracts.js';

const fields = ['projectId', 'intentId', 'editId', 'runId'];

export function quorumScope(input) {
  requireFields(input, fields);
  return Object.fromEntries(fields.map((key) => [key, requireIdentifier(input[key], key)]));
}

export function quorumSignal(scope, phase) {
  const payload = quorumScope(scope);
  if (phase !== 'PLANNING' && phase !== 'APPLYING') throw new TypeError('Invalid Quorum phase');
  const action = phase === 'PLANNING' ? 'requested' : 'decided';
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
  const phase = name === 'quorum-edit-requested' ? 'PLANNING' : 'APPLYING';
  const expected = quorumSignal(payload, phase);
  if (id !== expected.id || executionId !== expected.executionId || runId !== expected.runId)
    return null;
  return { scope: expected.payload, phase };
}
