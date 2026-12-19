import { unobserved } from '../shared/platform/telemetry.js';
import * as durable from 'durable-functions';
import { quorumScope } from '../shared/platform/quorum-signals.js';
import { createQuorumPhaseHandler } from '../shared/platform/quorum-workflow.js';
import { quorumInstanceId, quorumOrchestrator } from './quorum-client.js';

const inspect = 'quorum-check-v1';
const work = 'quorum-work-v1';
const retryMs = 30_000;

// These names, inputs and scheduling order belong to v1 replay history.
// PostgreSQL owns the phase and absolute deadline. Events carry no decisions.
function* orchestrate({ df }) {
  const scope = quorumScope(df.getInput());
  if (df.instanceId !== quorumInstanceId(scope)) throw new Error('Invalid Quorum instance');
  for (;;) {
    const { state, deadlineAt } = yield df.callActivityWithRetry(
      inspect,
      new durable.RetryOptions(retryMs, 5),
      scope,
    );
    if (deadlineAt === null) return { state };
    const due = Date.parse(deadlineAt);
    if (!Number.isFinite(due)) throw new Error('Invalid Quorum deadline');
    const now = df.currentUtcDateTime.getTime();
    if (due <= now) {
      // The check may predate delivery of its result, or the clocks may differ.
      yield df.createTimer(new Date(now + 1000));
      continue;
    }
    const next =
      state === 'AWAITING_APPROVAL'
        ? df.waitForExternalEvent('quorum-edit-decided')
        : df.callActivity(work, { scope, phase: state });
    const timeout = df.createTimer(new Date(due));
    const winner = yield df.Task.any([next, timeout]);
    if (winner !== timeout) timeout.cancel();
    // Task.any returns even a faulted activity as the winner. The next
    // check reconciles a commit whose response was lost before trying again.
    if (winner.isFaulted && df.currentUtcDateTime.getTime() < due) {
      yield df.createTimer(new Date(Math.min(due, df.currentUtcDateTime.getTime() + retryMs)));
    }
  }
}

export function registerQuorumOrchestration({ activities, oneShot, telemetry = unobserved }) {
  // Reserve time in the five-minute Functions invocation for controller I/O.
  const handle = createQuorumPhaseHandler({ activities, oneShot, dispatchBudgetMs: 240_000 });
  durable.app.orchestration(quorumOrchestrator, orchestrate);
  durable.app.activity(inspect, {
    handler: (input) =>
      telemetry.run('quorum.check', async () => {
        try {
          const { state, deadlineAt } = await activities.checkQuorumDeadline(quorumScope(input));
          return { state, deadlineAt };
        } catch {
          throw new Error('Quorum deadline check failed');
        }
      }),
  });
  durable.app.activity(work, {
    handler: ({ scope, phase }) =>
      telemetry.run('quorum.phase', async () => {
        try {
          await handle(scope, phase);
          return true;
        } catch {
          // Durable persists errors as well as return values. Keep model and
          // provider details, prompts and document content out of its history.
          throw new Error('Quorum work failed');
        }
      }),
  });
}
