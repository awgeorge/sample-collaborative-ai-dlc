import { functionTelemetry } from '../shared/platform/azure/telemetry.js';
import { ManagedIdentityCredential } from '@azure/identity';
import { app } from '@azure/functions';
import { createAzurePlatform } from '../shared/platform/azure/index.js';
import {
  azureApiConfiguration,
  azureIntentLaunchConfiguration,
  azureQuorumConfiguration,
} from './config.js';
import { registerPlatformApi } from './functions.js';
import { publishApplicationEvents } from '../shared/platform/application-events.js';

const quorumDispatch = azureQuorumConfiguration();
const settings = azureApiConfiguration();
const credential = new ManagedIdentityCredential({ clientId: settings.managedIdentityClientId });
const platform = await createAzurePlatform({
  ...settings,
  credential,
  quorumDispatch,
  intentLaunch: azureIntentLaunchConfiguration(process.env, credential),
});
const telemetry = functionTelemetry(app, 'aidlc-api');
registerPlatformApi({
  platform,
  telemetry,
  origin: process.env.APPLICATION_ORIGIN,
  taskHub: quorumDispatch?.taskHub,
  oneShot: platform.controllerActivities.dispatchQuorumModel,
});
if (platform.realtime)
  app.timer('application-events', {
    schedule: '*/5 * * * * *',
    runOnStartup: false,
    useMonitor: true,
    handler: () =>
      telemetry.run('events.publish', () =>
        publishApplicationEvents({
          outbox: platform.applicationEvents,
          realtime: platform.realtime,
        }),
      ),
  });
if (platform.files)
  app.timer('discussion-file-cleanup', {
    schedule: '0 */5 * * * *',
    runOnStartup: false,
    useMonitor: true,
    handler: () =>
      telemetry.run('storage.cleanup', async () => {
        await Promise.all([
          platform.files.cleanup(),
          platform.controllerActivities.intentWorkflow.files?.cleanup(),
          platform.controllerActivities.intentWorkflow.cleanupGateDrafts(),
        ]);
      }),
  });
app.hook.appTerminate(async () => {
  await platform.close();
});
