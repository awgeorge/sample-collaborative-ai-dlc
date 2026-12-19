import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { intentRuntimeVersion } from '../lambda/shared/platform/azure/intent-routes.js';

const revisionPattern = /^[a-f0-9]{40}$/;
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const manifestType = 'application/vnd.oci.image.manifest.v1+json';
const configType = 'application/vnd.oci.image.config.v1+json';
const layerType = 'application/vnd.oci.image.layer.v1.tar+gzip';
const npmLabel = 'io.aidlc.intent.npm-approval-sha256';
const runtimeLabel = 'io.aidlc.intent.runtime-version';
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
    throw new Error('Invalid local OCI descriptor');
  const file = path.join(directory, 'blobs/sha256', descriptor.digest.slice(7));
  const stat = await lstat(file);
  if (!stat.isFile() || stat.size !== descriptor.size || !stat.size)
    throw new Error('Invalid OCI blob size or type');
  const bytes = await readFile(file);
  if ('sha256:' + sha256(bytes) !== descriptor.digest) throw new Error('OCI digest mismatch');
  return { bytes, digest: descriptor.digest };
}

async function workerImage(directory, revision, profile, runtimeVersion, npmApproval) {
  const { manifests } = JSON.parse(await readFile(path.join(directory, 'index.json')));
  if (!Array.isArray(manifests) || manifests.length !== 1)
    throw new Error('Expected exactly one worker manifest');
  const manifest = await blob(directory, manifests[0], manifestType);
  const image = JSON.parse(manifest.bytes);
  if (
    image.schemaVersion !== 2 ||
    image.mediaType !== manifestType ||
    !Array.isArray(image.layers) ||
    !image.layers.length
  )
    throw new Error('Expected a runnable OCI image');
  const config = await blob(directory, image.config, configType);
  const { os, architecture, config: runtime } = JSON.parse(config.bytes);
  if (
    os !== 'linux' ||
    architecture !== 'amd64' ||
    runtime?.User !== 'node' ||
    runtime.Labels?.[revisionLabel] !== revision ||
    JSON.stringify(runtime.Entrypoint) !==
      JSON.stringify(['node', '/opt/' + profile.name + '/index.js']) ||
    (profile.name === 'intent' &&
      (runtime.Labels[runtimeLabel] !== intentRuntimeVersion(runtimeVersion) ||
        runtime.Labels[npmLabel] !== npmApproval ||
        !runtime.Env?.includes('RUNTIME_MCP_CREDENTIALS=gateway_only')))
  )
    throw new Error('Unexpected worker platform, revision or command');
  const blobs = [config];
  for (const layer of image.layers) blobs.push(await blob(directory, layer, layerType));
  return { manifest, blobs };
}

export async function verifyAzureRelease(profile, directory, revision, approvedHash) {
  const bytes = await readFile(path.join(directory, 'release.json'));
  if (sha256(bytes) !== approvedHash) throw new Error('Unapproved release');
  const release = JSON.parse(bytes);
  // v1 remains readable for anchored historical releases. Only intent
  // candidates have an independently approved package catalog in v2.
  const hasCatalog = profile.name === 'intent' && release.version === 2;
  if (
    (!hasCatalog && (release.version !== 1 || release.npm_approval_sha256 !== undefined)) ||
    !revisionPattern.test(revision) ||
    release.revision !== revision
  )
    throw new Error('Unexpected release version or revision');
  if (
    profile.name === 'intent' &&
    (release.kind !== 'intent' ||
      Object.keys(release.functions ?? {}).length !== profile.targets.length)
  )
    throw new Error('Unexpected intent release contents');
  if (hasCatalog) {
    const file = path.join(directory, 'npm-approval.json');
    const stat = await lstat(file);
    if (
      !stat.isFile() ||
      !stat.size ||
      stat.size > 128 * 1024 ||
      sha256(await readFile(file)) !== release.npm_approval_sha256
    )
      throw new Error('Unapproved npm catalog');
  }
  const image = await workerImage(
    path.join(directory, 'worker'),
    revision,
    profile,
    release.runtime_version,
    release.npm_approval_sha256,
  );
  if (image.manifest.digest !== release.worker_digest) throw new Error('Unapproved worker image');
  for (const name of profile.targets) {
    const zip = await readFile(path.join(directory, name, 'released-package.zip'));
    if (sha256(zip) !== release.functions[name])
      throw new Error('Unapproved Functions package for ' + name);
  }
  return { release, image };
}

export async function prepareAzureRelease(
  profile,
  { directory, revision, run = execFileSync, packageFunctions = profile.packageFunctions },
) {
  if (!revisionPattern.test(revision)) throw new Error('Expected a full Git revision');
  // Never reuse a candidate directory, including after a failed scan.
  await mkdir(directory, { mode: 0o700 });
  const context = await mkdtemp(path.join(tmpdir(), profile.name + '-context-'));
  let runtimeVersion, npmApproval;
  try {
    const version = await profile.packageWorker(context);
    if (profile.name === 'intent') {
      runtimeVersion = intentRuntimeVersion(version);
      const bytes = await readFile(path.join(context, 'checks/npm-approval.json'));
      npmApproval = sha256(bytes);
      await writeFile(path.join(directory, 'npm-approval.json'), bytes, { flag: 'wx' });
    }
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
        ...(runtimeVersion
          ? [
              '--label',
              runtimeLabel + '=' + runtimeVersion,
              '--label',
              npmLabel + '=' + npmApproval,
            ]
          : []),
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
  const { manifest } = await workerImage(worker, revision, profile, runtimeVersion, npmApproval);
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
  const release = {
    version: runtimeVersion ? 2 : 1,
    revision,
    worker_digest: manifest.digest,
    functions,
    ...(runtimeVersion
      ? { kind: 'intent', runtime_version: runtimeVersion, npm_approval_sha256: npmApproval }
      : { quorum_admission: 1 }),
  };
  const bytes = JSON.stringify(release, null, 2) + '\n';
  await writeFile(path.join(directory, 'release.json'), bytes, { flag: 'wx' });
  return { ...release, sha256: sha256(bytes) };
}

const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();

export async function packageReleaseCommand(prepare) {
  const [output, ...extra] = process.argv.slice(2);
  if (!output || extra.length) throw new Error('Expected a new release directory');
  if (git('status', '--porcelain')) throw new Error('Build the release from a clean checkout');
  const result = await prepare({
    directory: path.resolve(output),
    revision: git('rev-parse', 'HEAD'),
  });
  console.log(JSON.stringify(result, null, 2));
}
