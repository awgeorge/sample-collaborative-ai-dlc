import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { OrchestrationRuntimeStatus as Status } from 'durable-functions';
import { QUORUM_PHASE_HOURS } from '../shared/quorum-edit-timing.js';
import { parseQuorumSignal } from '../shared/platform/quorum-signals.js';

export const quorumOrchestrator = 'quorum-edit-v1';

export function quorumInstanceId({ projectId, intentId, editId, runId }) {
  const digest = createHash('sha256')
    .update(JSON.stringify([projectId, intentId, editId, runId]))
    .digest('hex');
  return 'quorum-' + digest;
}

async function lookup(client, instanceId) {
  try {
    return await client.getStatus(instanceId, { showInput: true });
  } catch (error) {
    // durable-functions 3.7 reports a missing instance as an untyped error.
    if (
      error.message?.startsWith(
        'DurableClient error: Durable Functions extension replied with HTTP 404 response.',
      )
    )
      return null;
    throw error;
  }
}

export function createQuorumWorkflow({ client, activities }) {
  return {
    quorumOnly: true,
    async signal(message) {
      const signal = parseQuorumSignal(message);
      if (!signal) return { accepted: false };
      const { scope, phase } = signal;
      // Check the captured binding and run even for a duplicate or a late rejection.
      const { state } = await activities.readQuorumEdit(scope);
      const active = Object.hasOwn(QUORUM_PHASE_HOURS, state);
      const instanceId = quorumInstanceId(scope);
      const matches = (status) =>
        status?.name === quorumOrchestrator &&
        status.instanceId === instanceId &&
        isDeepStrictEqual(status.input, scope);
      const status = await lookup(client, instanceId);
      if (!status) {
        if (!active) return { accepted: true };
        // A decision can arrive before the start receipt. The instance always
        // resumes from the committed phase, including an approved edit.
        const started = await client.startNew(quorumOrchestrator, { instanceId, input: scope });
        return { accepted: started === instanceId };
      }
      if (!matches(status)) return { accepted: false };
      if (status.runtimeStatus === Status.Pending && phase === 'PLANNING')
        return { accepted: true };
      if (status.runtimeStatus !== Status.Running) return { accepted: !active };
      if (phase === 'APPLYING') {
        // A wake-up carries no authority. Replayed events never select documents.
        await client.raiseEvent(instanceId, message.name, { id: message.id });
        // The SDK also resolves raiseEvent on HTTP 410. If the instance
        // stopped during delivery, only a committed outcome settles the edit.
        if (active) {
          const after = await lookup(client, instanceId);
          if (!matches(after)) return { accepted: false };
          if (after.runtimeStatus !== Status.Running) {
            const latest = await activities.readQuorumEdit(scope);
            return { accepted: !Object.hasOwn(QUORUM_PHASE_HOURS, latest.state) };
          }
        }
      }
      return { accepted: true };
    },
  };
}
