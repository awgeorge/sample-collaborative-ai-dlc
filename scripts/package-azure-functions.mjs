import archiver from 'archiver';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { packageAzure } from './package-azure.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
// Publish both private destinations before their controller.
export const intentFunctionTargets = [
  'azure-intent-broker',
  'azure-intent-gateway',
  'azure-intent-controller',
];
export const functionTargets = ['azure-quorum', 'azure-broker', 'azure-api'];
export const releaseDirectory = path.join(root, 'lambda/dist/quorum');

// Let npm select the transitive closure, including nested versions and peers.
// Standalone npm ci on the entire workspace lock also installs unrelated SDKs.
async function installRuntime(directory) {
  const manifest = JSON.parse(await readFile(path.join(directory, 'package.json'), 'utf8'));
  const { packages } = JSON.parse(await readFile(path.join(root, 'package-lock.json'), 'utf8'));
  const lock = path.join(directory, 'package-lock.json');
  await writeFile(
    lock,
    JSON.stringify({
      name: manifest.name,
      lockfileVersion: 3,
      requires: true,
      packages: {
        '': manifest,
        ...Object.fromEntries(
          Object.entries(packages).filter(
            ([name, entry]) => name.startsWith('node_modules/') && !entry.link && !entry.dev,
          ),
        ),
      },
    }),
  );
  const npm = (...args) =>
    execFileSync(
      'npm',
      [...args, '--ignore-scripts', '--no-audit', '--no-fund', '--omit=dev', '--no-bin-links'],
      { cwd: directory, stdio: ['ignore', 'ignore', 'inherit'] },
    );
  npm('prune', '--package-lock-only', '--offline');
  const selected = JSON.parse(await readFile(lock, 'utf8')).packages;
  for (const [name, entry] of Object.entries(selected)) {
    if (!name) continue;
    const pinned = packages[name];
    if (
      !pinned?.integrity?.startsWith('sha512-') ||
      pinned.integrity !== entry.integrity ||
      pinned.resolved !== entry.resolved ||
      pinned.version !== entry.version ||
      entry.hasInstallScript ||
      entry.cpu ||
      entry.os ||
      /^node_modules\/(?:@aws-sdk|@github|gremlin|vitest)(?:\/|$)/.test(name)
    )
      throw new Error('Unexpected Azure Functions runtime dependency: ' + name);
  }
  npm('ci', '--prefer-offline');
}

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
      await packageAzure(target, staging);
      await installRuntime(staging);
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
