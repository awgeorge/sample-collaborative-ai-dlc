import { requireFields } from './contracts.js';
import { readHttpJson } from './http.js';
import { deliverWorkflowSignals } from './workflow-signals.js';

// No hosted listener is configured by default. Accepting an edit without a
// listener would leave a PLANNING record blocking every other edit and resume.
export function createWorkflowHttp({ platform, workflow, log }) {
  if (typeof workflow?.signal !== 'function') return null;
  return async (request, actor, scope, [artifactId, editId]) => {
    const input = await readHttpJson(request);
    let result;
    if (artifactId) {
      requireFields(input, ['changeDescription']);
      const body = await platform.knowledge.requestQuorumEdit(scope, {
        ...input,
        actor,
        artifactId,
      });
      result = { status: 202, body };
    } else {
      requireFields(input, ['decision', 'approvedArtifactIds']);
      const body = await platform.knowledge.decideQuorumEdit(scope, { ...input, actor, editId });
      result = { status: 200, body };
    }
    // The state change and signal are already durable. Respond with the
    // committed result even if the immediate send loses its acknowledgement.
    try {
      await deliverWorkflowSignals({
        outbox: platform.outbox,
        workflow,
        executionId: scope.intentId,
      });
    } catch {
      log.warn('Workflow signal delivery pending');
    }
    return result;
  };
}
