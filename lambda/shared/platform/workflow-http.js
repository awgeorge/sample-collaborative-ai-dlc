import { mapHumanTask } from '../intent-detail-dto.js';
import { mapSteering } from '../intent-dto.js';
import { conditionalFailure, PlatformError, requireFields } from './contracts.js';
import { readHttpJson } from './http.js';
import { deliverWorkflowSignals } from './workflow-signals.js';

// No hosted listener is configured by default. Accepting an edit without a
// listener would leave a PLANNING record blocking every other edit and resume.
export function createWorkflowHttp({ platform, workflow, intentRoute, log }) {
  if (!intentRoute && typeof workflow?.signal !== 'function') return null;
  return async (request, actor, scope, { artifactId, editId, humanTaskId }) => {
    if (intentRoute && !humanTaskId) throw conditionalFailure();
    const input = await readHttpJson(request, humanTaskId ? 96 * 1024 : undefined);
    let result;
    if (humanTaskId) {
      requireFields(input, ['answer', 'status', 'steering', 'attachmentIds']);
      if (
        input.attachmentIds != null &&
        (!Array.isArray(input.attachmentIds) || (!intentRoute && input.attachmentIds.length))
      )
        throw new PlatformError(
          'GATE_ATTACHMENTS_UNAVAILABLE',
          'Gate attachments are not supported',
          409,
        );
      if (input.steering != null && typeof input.steering !== 'string')
        throw new PlatformError('INVALID_STEERING', 'Expected a steering message');
      const answered = await platform.execution.answerHumanTask(
        {
          executionId: scope.intentId,
          humanTaskId,
          status: input.status ?? 'answered',
          answer: input.answer,
          answeredBy: actor.userId,
          answeredByName: actor.displayName,
        },
        {
          projectId: scope.projectId,
          steering: input.steering?.trim(),
          ...(intentRoute && { attachmentIds: input.attachmentIds ?? [] }),
          intentRoute: intentRoute ?? workflow.intentRoute,
        },
      );
      if (!answered) throw conditionalFailure('Gate or reviewed evidence changed');
      result = {
        status: 200,
        body: {
          ...mapHumanTask(answered.gate),
          steering: answered.steering ? mapSteering(answered.steering) : null,
        },
      };
    } else if (artifactId) {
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
    // A separate intent host relays its own route from the durable outbox.
    if (intentRoute) return result;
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
