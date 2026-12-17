import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { packageAzureFunctions, functionTargets } from './package-azure-functions.mjs';
import { packageQuorumWorker } from './package-quorum-worker.mjs';

const revisionPattern = /^[a-f0-9]{40}$/;
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const manifestType = 'application/vnd.oci.image.manifest.v1+json';
const configType = 'application/vnd.oci.image.config.v1+json';
const layerType = 'application/vnd.oci.image.layer.v1.tar+gzip';
const revisionLabel = 'org.opencontainers.image.revision';

// Only local descriptors are accepted. Never resolve a URL or include an
// unreferenced file from a downloaded artifact in a registry upload.
async function blob(directory, descriptor, type) {
  if (
    descriptor?.mediaType !== type ||
    !/^sha256:[a-f0-9]{64}$/.test(descriptor.digest) ||
    descriptor.urls !== undefined ||
    descriptor.data !== undefined
  )
    throw new Error('Invalid local Quorum OCI descriptor');
  const file = path.join(directory, 'blobs/sha256', descriptor.digest.slice(7));
  const stat = await lstat(file);
  if (!stat.isFile() || stat.size !== descriptor.size || !stat.size)
    throw new Error('Invalid Quorum OCI blob size or type');
  const bytes = await readFile(file);
  if ('sha256:' + sha256(bytes) !== descriptor.digest)
    throw new Error('Quorum OCI digest mismatch');
  return { bytes, digest: descriptor.digest };
}

async function workerImage(directory, revision) {
  const { manifests } = JSON.parse(await readFile(path.join(directory, 'index.json')));
  if (!Array.isArray(manifests) || manifests.length !== 1)
    throw new Error('Expected exactly one Quorum worker manifest');
  const manifest = await blob(directory, manifests[0], manifestType);
  const image = JSON.parse(manifest.bytes);
  if (
    image.schemaVersion !== 2 ||
    image.mediaType !== manifestType ||
    !Array.isArray(image.layers) ||
    !image.layers.length
  )
    throw new Error('Expected a runnable Quorum OCI image');
  const config = await blob(directory, image.config, configType);
  const { os, architecture, config: runtime } = JSON.parse(config.bytes);
  if (
    os !== 'linux' ||
    architecture !== 'amd64' ||
    runtime?.User !== 'node' ||
    runtime.Labels?.[revisionLabel] !== revision ||
    JSON.stringify(runtime.Entrypoint) !== JSON.stringify(['node', '/opt/quorum/index.js'])
  )
    throw new Error('Unexpected Quorum worker platform, revision or command');
  const blobs = [config];
  for (const layer of image.layers) blobs.push(await blob(directory, layer, layerType));
  return { manifest, blobs };
}

export async function verifyQuorumRelease(directory, revision, approvedHash) {
  const bytes = await readFile(path.join(directory, 'release.json'));
  if (sha256(bytes) !== approvedHash) throw new Error('Unapproved Quorum release');
  const release = JSON.parse(bytes);
  if (release.version !== 1 || !revisionPattern.test(revision) || release.revision !== revision)
    throw new Error('Unexpected Quorum release version or revision');
  const image = await workerImage(path.join(directory, 'worker'), revision);
  if (image.manifest.digest !== release.worker_digest)
    throw new Error('Unapproved Quorum worker image');
  for (const name of functionTargets) {
    const zip = await readFile(path.join(directory, name, 'released-package.zip'));
    if (sha256(zip) !== release.functions[name])
      throw new Error('Unapproved Functions package for ' + name);
  }
  return { release, image };
}

export async function prepareQuorumRelease({
  directory,
  revision,
  run = execFileSync,
  packageFunctions = packageAzureFunctions,
}) {
  if (!revisionPattern.test(revision)) throw new Error('Expected a full Git revision');
  // Never reuse a candidate directory, including after a failed scan.
  await mkdir(directory, { mode: 0o700 });
  const context = await mkdtemp(path.join(tmpdir(), 'quorum-context-'));
  try {
    await packageQuorumWorker(context);
    run(
      'docker',
      [
        'buildx',
        'build',
        '--platform',
        'linux/amd64',
        '--provenance=false',
        '--sbom=false',
        '--label',
        revisionLabel + '=' + revision,
        '--output',
        'type=oci,dest=worker,tar=false',
        context,
      ],
      { cwd: directory, stdio: 'inherit' },
    );
  } finally {
    await rm(context, { recursive: true, force: true });
  }
  const worker = path.join(directory, 'worker');
  const { manifest } = await workerImage(worker, revision);
  // Same pinned scanner and OS severity gate as container-images.yml. Scan
  // the local layout read-only without a Docker socket or registry login.
  run(
    'docker',
    [
      'run',
      '--rm',
      '-v',
      worker + ':/image:ro',
      'public.ecr.aws/aquasecurity/trivy:0.76.2@sha256:8f6bb947dbc528902e11f2f5be52f7b519f6a39d5d148f41166f2040499768fb',
      'image',
      '--input',
      '/image@' + manifest.digest,
      '--scanners',
      'vuln',
      '--pkg-types',
      'os',
      '--severity',
      'HIGH,CRITICAL',
      '--ignore-unfixed',
      '--exit-code',
      '1',
      '--no-progress',
    ],
    { stdio: 'inherit' },
  );
  const functions = await packageFunctions(directory);
  const release = { version: 1, revision, worker_digest: manifest.digest, functions };
  const bytes = JSON.stringify(release, null, 2) + '\n';
  await writeFile(path.join(directory, 'release.json'), bytes, { flag: 'wx' });
  return { ...release, sha256: sha256(bytes) };
}

const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [output, ...extra] = process.argv.slice(2);
  if (!output || extra.length) throw new Error('Expected a new release directory');
  if (git('status', '--porcelain')) throw new Error('Build the release from a clean checkout');
  const result = await prepareQuorumRelease({
    directory: path.resolve(output),
    revision: git('rev-parse', 'HEAD'),
  });
  console.log(JSON.stringify(result, null, 2));
}
