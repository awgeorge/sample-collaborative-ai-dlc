import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

export const revision = 'a'.repeat(40);
export const hash = (data) => createHash('sha256').update(data).digest('hex');

export function temporaryRelease(t) {
  const temp = mkdtempSync(path.join(tmpdir(), 'quorum release '));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  return path.join(temp, 'candidate');
}

export function fixtureImage(
  directory,
  { platform, user, external, source = revision, runtimeVersion, npmApproval } = {},
) {
  const worker = path.join(directory, 'worker');
  const blobs = path.join(worker, 'blobs/sha256');
  mkdirSync(blobs, { recursive: true });
  const blob = (mediaType, data) => {
    const bytes = Buffer.from(JSON.stringify(data));
    const digest = hash(bytes);
    writeFileSync(path.join(blobs, digest), bytes);
    return {
      mediaType: 'application/vnd.oci.image.' + mediaType,
      digest: 'sha256:' + digest,
      size: bytes.length,
    };
  };
  const config = blob('config.v1+json', {
    os: 'linux',
    architecture: platform ?? 'amd64',
    config: {
      User: user ?? 'node',
      Entrypoint: ['node', runtimeVersion ? '/opt/intent/index.js' : '/opt/quorum/index.js'],
      ...(runtimeVersion ? { Env: ['RUNTIME_MCP_CREDENTIALS=gateway_only'] } : {}),
      Labels: {
        'org.opencontainers.image.revision': source,
        ...(npmApproval ? { 'io.aidlc.intent.npm-approval-sha256': npmApproval } : {}),
        ...(runtimeVersion ? { 'io.aidlc.intent.runtime-version': runtimeVersion } : {}),
      },
    },
  });
  const layer = blob('layer.v1.tar+gzip', 'fixture');
  if (external) layer.urls = ['https://outside.example.org'];
  const manifest = blob('manifest.v1+json', {
    schemaVersion: 2,
    mediaType: 'application/vnd.oci.image.manifest.v1+json',
    config,
    layers: [layer],
  });
  writeFileSync(path.join(worker, 'index.json'), JSON.stringify({ manifests: [manifest] }));
  return { manifest, layer: path.join(blobs, layer.digest.slice(7)) };
}

export function fixturePackages(
  directory,
  targets = ['azure-quorum', 'azure-broker', 'azure-api'],
) {
  const digests = {};
  for (const target of targets) {
    mkdirSync(path.join(directory, target));
    writeFileSync(path.join(directory, target, 'released-package.zip'), target);
    digests[target] = hash(target);
  }
  return digests;
}
