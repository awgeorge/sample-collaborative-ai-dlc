import { fileURLToPath } from 'node:url';
import {
  packageReleaseCommand,
  prepareAzureRelease,
  verifyAzureRelease,
} from './azure-release-package.mjs';
import { packageAzureFunctions, functionTargets } from './package-azure-functions.mjs';
import { packageQuorumWorker } from './package-quorum-worker.mjs';

const profile = {
  name: 'quorum',
  targets: functionTargets,
  packageFunctions: packageAzureFunctions,
  packageWorker: packageQuorumWorker,
};
export const prepareQuorumRelease = (options) => prepareAzureRelease(profile, options);
export const verifyQuorumRelease = (directory, revision, approvedHash) =>
  verifyAzureRelease(profile, directory, revision, approvedHash);

if (process.argv[1] === fileURLToPath(import.meta.url))
  await packageReleaseCommand(prepareQuorumRelease);
