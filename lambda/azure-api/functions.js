import { app } from '@azure/functions';
import * as durable from 'durable-functions';
import { deliverWorkflowSignals } from '../shared/platform/workflow-signals.js';
import { createAzureApi } from './http.js';
import { createAzureIntentDispatcher } from './intent-dispatch.js';
import { createIntentClient, intentRoute } from './intent-client.js';
import { registerIntentOrchestration } from './intent-orchestrator.js';
import { createQuorumWorkflow } from './quorum-client.js';
import { registerQuorumOrchestration } from './quorum-orchestrator.js';

// Only a trusted composition root can supply the idempotent dispatcher.
// Without it the API needs no task hub or client binding and admits no edits.
export function registerPlatformApi({
  platform,
  origin,
  oneShot,
  dispatchIntent,
  intentWorker,
  taskHub,
  getClient = durable.getClient,
}) {
  const http = {
    route: '{*path}',
    authLevel: 'anonymous',
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  };
  if (intentWorker !== undefined) {
    if (dispatchIntent !== undefined) throw new TypeError('Choose one intent dispatcher');
    dispatchIntent = createAzureIntentDispatcher({ ...intentWorker, platform, taskHub });
  }
  const intents = dispatchIntent !== undefined;
  if (!intents && oneShot === undefined) {
    app.http('platform-api', { ...http, handler: createAzureApi({ platform, origin }) });
    return;
  }

  const activities = platform.controllerActivities;
  if (intents) {
    // Quorum rollout and drain assume a dedicated hub. Never put intent
    // history or its timers in the Quorum host.
    if (oneShot !== undefined) throw new TypeError('Intent and Quorum require separate hosts');
    if (dispatchIntent?.reconcile) {
      if (dispatchIntent.route !== intentRoute(taskHub))
        throw new TypeError('Intent worker route changed');
      app.timer('intent-workers', {
        schedule: '*/10 * * * * *',
        runOnStartup: false,
        useMonitor: true,
        extraInputs: [durable.input.durableClient()],
        handler: async (_timer, context) => {
          if (getClient(context).taskHubName !== taskHub.name) return;
          const results = await Promise.all(
            Array.from({ length: 4 }, () => dispatchIntent.reconcile()),
          );
          if (results.includes('retry')) context.warn('Intent worker reconciliation pending');
        },
      });
    }
    registerIntentOrchestration({
      activities,
      dispatch: dispatchIntent,
      route: intentRoute(taskHub),
    });
  } else {
    if (platform.provider === 'azure' && !taskHub?.name)
      throw new TypeError('A Quorum task hub is required');
    registerQuorumOrchestration({ activities, oneShot });
  }
  const workflow = (context) => {
    const client = getClient(context);
    if (intents) return createIntentClient({ client, taskHub, intent: activities.intentWorkflow });
    if (taskHub && client.taskHubName !== taskHub.name) return undefined;
    return createQuorumWorkflow({ activities, client });
  };
  app.http('platform-api', {
    ...http,
    extraInputs: [durable.input.durableClient()],
    handler: (request, context) =>
      createAzureApi({ platform, origin, workflow: workflow(context) })(request),
  });
  app.timer(intents ? 'intent-signals' : 'quorum-signals', {
    schedule: '*/15 * * * * *',
    runOnStartup: false,
    useMonitor: true,
    extraInputs: [durable.input.durableClient()],
    handler: (_timer, context) =>
      deliverWorkflowSignals({ outbox: platform.outbox, workflow: workflow(context) }),
  });
  if (intents) return;
  // Run separately so a failing task hub cannot keep expired edits locked.
  app.timer('quorum-deadlines', {
    schedule: '0 * * * * *',
    runOnStartup: false,
    useMonitor: true,
    handler: () => activities.expireDueQuorumEdits(),
  });
}
