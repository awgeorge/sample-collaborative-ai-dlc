import { unobserved } from '../shared/platform/telemetry.js';
import * as durable from 'durable-functions';
import { intentScope } from '../shared/platform/intent-workflow.js';
import { intentInstanceId, intentOrchestrator, intentWake } from './intent-client.js';

const step = 'intent-step-v1';
const outcomes = ['SUCCEEDED', 'FAILED', 'CANCELLED', 'SUPERSEDED'];

// Scheduling order and the wake name are part of the v1 replay contract.
// Events can arrive before the wait or disappear across continueAsNew.
// Every new generation starts by reconciling the committed cursor.
function* orchestrate({ df }) {
  const scope = intentScope(df.getInput());
  if (df.instanceId !== intentInstanceId(scope)) throw new Error('Invalid intent instance');
  for (let count = 0; count < 32; count++) {
    const { state } = yield df.callActivityWithRetry(
      step,
      new durable.RetryOptions(30000, 5),
      scope,
    );
    if (outcomes.includes(state)) return { state };
    if (state === 'RUNNING') continue;
    if (state !== 'WAITING') throw new Error('Invalid intent progress');
    const wake = df.waitForExternalEvent(intentWake);
    const timer = df.createTimer(new Date(df.currentUtcDateTime.getTime() + 300000));
    const winner = yield df.Task.any([wake, timer]);
    // End the generation with the outstanding wait when the timer wins.
    if (winner === timer) break;
    timer.cancel();
  }
  df.continueAsNew(scope);
}

export function registerIntentOrchestration({
  activities,
  dispatch,
  route,
  telemetry = unobserved,
}) {
  if (
    !route ||
    typeof dispatch !== 'function' ||
    typeof activities?.intentWorkflow?.step !== 'function'
  )
    throw new TypeError('A trusted intent dispatcher and workflow are required');
  durable.app.orchestration(intentOrchestrator, orchestrate);
  durable.app.activity(step, {
    handler: (input) =>
      telemetry.run('intent.step', async () => {
        try {
          const scope = intentScope(input);
          if (scope.route !== route) throw new Error('Wrong intent route');
          const { state } = await activities.intentWorkflow.step(scope, { activities, dispatch });
          if (!['RUNNING', 'WAITING', ...outcomes].includes(state))
            throw new Error('Invalid intent state');
          return { state };
        } catch (error) {
          // A Quorum edit can hold a parked gate longer than an activity retry
          // window. The reconciliation timer will check again after it settles.
          if (error?.code === 'quorum_edit_active') return { state: 'WAITING' };
        }
        // Durable stores activity errors. Do not attach provider error details.
        throw new Error('Intent workflow step failed');
      }),
  });
}
