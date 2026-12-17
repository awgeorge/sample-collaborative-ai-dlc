import { app } from '@azure/functions';
import { createAzurePlatform } from '../shared/platform/azure/index.js';
import { azureApiConfiguration } from './config.js';
import { registerPlatformApi } from './functions.js';
import { publishApplicationEvents } from '../shared/platform/application-events.js';

const platform = await createAzurePlatform(azureApiConfiguration());
registerPlatformApi({ platform, origin: process.env.APPLICATION_ORIGIN });
if (platform.realtime)
  app.timer('application-events', {
    schedule: '*/5 * * * * *',
    runOnStartup: false,
    useMonitor: true,
    handler: () =>
      publishApplicationEvents({
        outbox: platform.applicationEvents,
        realtime: platform.realtime,
      }),
  });
if (platform.files)
  app.timer('discussion-file-cleanup', {
    schedule: '0 */5 * * * *',
    runOnStartup: false,
    useMonitor: true,
    handler: () => platform.files.cleanup(),
  });
app.hook.appTerminate(async () => {
  await platform.close();
});
