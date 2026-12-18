import archiver from 'archiver';
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { stageAzureRuntime } from './package-azure.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
// Publish both private destinations before their controller.
export const intentFunctionTargets = [
  'azure-intent-broker',
  'azure-intent-gateway',
  'azure-intent-controller',
];
export const functionTargets = ['azure-quorum', 'azure-broker', 'azure-api'];
export const releaseDirectory = path.join(root, 'lambda/dist/quorum');

// A fixed order, mode and timestamp make the digest independent of build time.
async function archive(directory, destination) {
  const files = await readdir(directory, { withFileTypes: true, recursive: true });
  const names = [];
  for (const file of files) {
    if (file.isDirectory()) continue;
    if (!file.isFile()) throw new Error('Expected only regular files in the Functions package');
    const name = path
      .relative(directory, path.join(file.parentPath, file.name))
      .split(path.sep)
      .join('/');
    if (name !== 'node_modules/.package-lock.json') names.push(name);
  }
  const zip = archiver('zip', { statConcurrency: 1, zlib: { level: 6 } });
  zip.on('warning', (error) => zip.destroy(error));
  const completed = pipeline(zip, createWriteStream(destination));
  for (const name of names.toSorted()) {
    zip.file(path.join(directory, name), {
      name,
      date: new Date('1980-01-01T00:00:00Z'),
      mode: 0o644,
    });
  }
  await Promise.all([completed, zip.finalize()]);
}

export const packageAzureFunctions = (output = releaseDirectory) =>
  packageTargets(output, functionTargets);
// Keep private redemption out of the Quorum manifest and deployment pipeline.
export const packageIntentBroker = (output = path.join(root, 'lambda/dist/intent-broker')) =>
  packageTargets(output, ['azure-intent-broker']);
export const packageIntentFunctions = (output = path.join(root, 'lambda/dist/intent')) =>
  packageTargets(output, intentFunctionTargets);

async function packageTargets(output, targets) {
  const digests = {};
  for (const target of targets) {
    const staging = await mkdtemp(path.join(tmpdir(), 'aidlc-functions-'));
    try {
      await stageAzureRuntime(target, staging);
      const directory = path.join(output, target);
      await mkdir(directory, { recursive: true });
      const destination = path.join(directory, 'released-package.zip');
      await archive(staging, destination);
      digests[target] = createHash('sha256')
        .update(await readFile(destination))
        .digest('hex');
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }
  await writeFile(path.join(output, 'sha256.json'), JSON.stringify(digests, null, 2) + '\n');
  return digests;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const flag = process.argv[2];
  if (flag === '--intent') console.log(await packageIntentFunctions());
  else if (flag === '--intent-broker') console.log(await packageIntentBroker());
  else if (flag === undefined) console.log(await packageAzureFunctions());
  else throw new Error('Unknown Azure Functions package option');
}
