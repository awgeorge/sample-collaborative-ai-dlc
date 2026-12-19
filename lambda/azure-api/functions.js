import { unobserved } from '../shared/platform/telemetry.js';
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
  telemetry = unobserved,
  getClient = durable.getClient,
}) {
  const http = {
    route: '{*path}',
    authLevel: 'anonymous',
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  };
  const intents = dispatchIntent !== undefined || intentWorker !== undefined;
  if (!intents && oneShot === undefined) {
    app.http('platform-api', { ...http, handler: createAzureApi({ platform, origin, telemetry }) });
    return;
  }
  const activities = platform.controllerActivities;
  let workflow;
  if (intents) {
    if (oneShot !== undefined) throw new TypeError('Intent and Quorum require separate hosts');
    workflow = registerIntentController({
      platform,
      taskHub,
      intentWorker,
      dispatchIntent,
      getClient,
      telemetry,
    });
  } else {
    if (platform.provider === 'azure' && !taskHub?.name)
      throw new TypeError('A Quorum task hub is required');
    registerQuorumOrchestration({ activities, oneShot, telemetry });
    workflow = (context) => {
      const client = getClient(context);
      if (taskHub && client.taskHubName !== taskHub.name) return undefined;
      return createQuorumWorkflow({ activities, client });
    };
    registerSignals('quorum-signals', platform, workflow, telemetry);
  }
  app.http('platform-api', {
    ...http,
    extraInputs: [durable.input.durableClient()],
    handler: (request, context) =>
      createAzureApi({ platform, origin, telemetry, workflow: workflow(context) })(request),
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

function registerSignals(name, platform, workflow, telemetry, queues) {
  app.timer(name, {
    schedule: '*/15 * * * * *',
    runOnStartup: false,
    useMonitor: true,
    extraInputs: [durable.input.durableClient()],
    handler: async (_timer, context) => {
      const target = workflow(context);
      const { outbox } = platform;
      const sample =
        target &&
        telemetry.sampleQueues?.({
          ...queues,
          [name]: () =>
            outbox.pending({ intentRoute: target.intentRoute, quorumOnly: target.quorumOnly }),
        });
      const [delivered] = await Promise.all([
        deliverWorkflowSignals({ outbox, workflow: target, telemetry }),
        sample,
      ]);
      return delivered;
    },
  });
}

// The dedicated controller ZIP registers no HTTP trigger.
export function registerIntentController({
  platform,
  taskHub,
  intentWorker,
  dispatchIntent,
  telemetry = unobserved,
  getClient = durable.getClient,
}) {
  if (intentWorker !== undefined) {
    if (dispatchIntent !== undefined) throw new TypeError('Choose one intent dispatcher');
    dispatchIntent = createAzureIntentDispatcher({ ...intentWorker, platform, taskHub, telemetry });
  }
  const activities = platform.controllerActivities;
  const route = intentRoute(taskHub);
  if (dispatchIntent?.reconcile) {
    if (dispatchIntent.route !== route) throw new TypeError('Intent worker route changed');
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
        if ((await dispatchIntent.reconcileDelivery?.()) === 'retry')
          context.warn('GitHub delivery reconciliation pending');
        if (results.includes('retry')) context.warn('Intent worker reconciliation pending');
      },
    });
  }
  registerIntentOrchestration({
    activities,
    dispatch: dispatchIntent,
    telemetry,
    route,
  });
  const workflow = (context) =>
    createIntentClient({ client: getClient(context), taskHub, intent: activities.intentWorkflow });
  registerSignals('intent-signals', platform, workflow, telemetry, dispatchIntent?.queues);
  return workflow;
}
