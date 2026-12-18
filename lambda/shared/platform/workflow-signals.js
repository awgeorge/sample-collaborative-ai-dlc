import { unobserved } from './telemetry.js';
import { PlatformError } from './contracts.js';

// A successful send can lose its acknowledgement. The workflow host must
// accept duplicate IDs and target only the run named by the committed signal.
export async function deliverWorkflowSignals({
  outbox,
  workflow,
  executionId: target,
  telemetry = unobserved,
}) {
  if (typeof workflow?.signal !== 'function')
    throw new PlatformError('WORKFLOW_UNAVAILABLE', 'Workflow transport is not configured', 501);

  const batch = await telemetry.run('workflow.claim', () =>
    outbox.claim({
      executionId: target,
      ...(workflow.intentRoute ? { intentRoute: workflow.intentRoute } : {}),
      ...(workflow.quorumOnly ? { quorumOnly: true } : {}),
    }),
  );
  const results = await Promise.allSettled(
    batch.map(({ id, executionId, runId, name, payload, leaseId, traceparent }) =>
      telemetry.run(
        'workflow.signal',
        async () => {
          if (payload?.runId !== runId) return false;
          const receipt = await workflow.signal({ id, executionId, runId, name, payload });
          if (receipt?.accepted !== true) return false;
          await outbox.acknowledge({ id, leaseId });
          return true;
        },
        { parent: traceparent },
      ),
    ),
  );
  const pending = results.filter((result) => result.status === 'rejected' || !result.value).length;
  if (pending)
    throw new PlatformError(
      'WORKFLOW_SIGNALS_PENDING',
      `${pending} workflow signals await retry`,
      503,
    );
  return { delivered: batch.length };
}
