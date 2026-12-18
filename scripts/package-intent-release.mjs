import { fileURLToPath } from 'node:url';
import {
  packageReleaseCommand,
  prepareAzureRelease,
  verifyAzureRelease,
} from './azure-release-package.mjs';
import { packageIntentFunctions, intentFunctionTargets } from './package-azure-functions.mjs';
import { packageIntentWorker } from './package-intent-worker.mjs';

const profile = {
  name: 'intent',
  targets: intentFunctionTargets,
  packageFunctions: packageIntentFunctions,
  packageWorker: packageIntentWorker,
};
export const prepareIntentRelease = (options) => prepareAzureRelease(profile, options);
export const verifyIntentRelease = (directory, revision, approvedHash) =>
  verifyAzureRelease(profile, directory, revision, approvedHash);

if (process.argv[1] === fileURLToPath(import.meta.url))
  await packageReleaseCommand(prepareIntentRelease);
