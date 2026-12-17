import { app } from '@azure/functions';
import * as durable from 'durable-functions';
import { deliverWorkflowSignals } from '../shared/platform/workflow-signals.js';
import { createAzureApi } from './http.js';
import { createQuorumWorkflow } from './quorum-client.js';
import { registerQuorumOrchestration } from './quorum-orchestrator.js';

// Only a trusted composition root can supply the idempotent dispatcher.
// Without it the API needs no task hub or client binding and admits no edits.
export function registerPlatformApi({ platform, origin, oneShot, getClient = durable.getClient }) {
  const http = {
    route: '{*path}',
    authLevel: 'anonymous',
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  };
  if (oneShot === undefined) {
    app.http('platform-api', { ...http, handler: createAzureApi({ platform, origin }) });
    return;
  }

  const activities = platform.controllerActivities;
  registerQuorumOrchestration({ activities, oneShot });
  const workflow = (context) => createQuorumWorkflow({ activities, client: getClient(context) });
  app.http('platform-api', {
    ...http,
    extraInputs: [durable.input.durableClient()],
    handler: (request, context) =>
      createAzureApi({ platform, origin, workflow: workflow(context) })(request),
  });
  app.timer('quorum-signals', {
    schedule: '*/15 * * * * *',
    runOnStartup: false,
    useMonitor: true,
    extraInputs: [durable.input.durableClient()],
    handler: (_timer, context) =>
      deliverWorkflowSignals({ outbox: platform.outbox, workflow: workflow(context) }),
  });
  // Run separately so a failing task hub cannot keep expired edits locked.
  app.timer('quorum-deadlines', {
    schedule: '0 * * * * *',
    runOnStartup: false,
    useMonitor: true,
    handler: () => activities.expireDueQuorumEdits(),
  });
}
