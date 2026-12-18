import { createHash } from 'node:crypto';
import { npmDependencies } from './intent-check-npm.js';
import { requireFields } from './contracts.js';

export const checkProfile = 'typescript-v1';
export const npmProfile = 'typescript-npm-v1';
export const supportedCheckProfile = (profile) =>
  profile === checkProfile || profile === npmProfile;
export const packageMetadata = (name) => name === 'package.json' || name === 'package-lock.json';
export const checkFileLimit = 100;
export const checkInputLimit = 1024 * 1024;
export const checkTimeout = 12000;
export const digest = (value) => createHash('sha256').update(value).digest('hex');

export class UnsupportedCheck extends Error {}

export const checkDocumentation = (name) =>
  /(?:^|\/)(?:readme|license|notice)$|\.(?:md|txt)$/i.test(name);

// Metadata shares the input budget but never becomes compiler input. Only
// the npm profile may supply it and both manifests must validate together.
export function checkSources(sources, profile = checkProfile) {
  const npm = profile === npmProfile;
  if (
    !supportedCheckProfile(profile) ||
    !Array.isArray(sources) ||
    sources.length > checkFileLimit + (npm ? 2 : 0) ||
    Buffer.byteLength(JSON.stringify(sources)) > checkInputLimit
  )
    throw new UnsupportedCheck();
  const files = new Map();
  const metadata = new Map();
  let tests = 0;
  for (const entry of sources) {
    if (!Array.isArray(entry) || entry.length !== 2) throw new UnsupportedCheck();
    const [name, text] = entry;
    if (npm && packageMetadata(name)) {
      if (metadata.has(name) || typeof text !== 'string' || Buffer.byteLength(text) > 128 * 1024)
        throw new UnsupportedCheck();
      metadata.set(name, text);
      continue;
    }
    if (
      typeof name !== 'string' ||
      typeof text !== 'string' ||
      name.length > 240 ||
      !/^(?:src|test)\/(?:[\w-]+\/)*[\w-]+(?:\.test)?\.ts$/.test(name) ||
      name.startsWith('test/') !== name.endsWith('.test.ts') ||
      files.has(name) ||
      Buffer.byteLength(text) > 128 * 1024
    )
      throw new UnsupportedCheck();
    files.set(name, text);
    if (name.startsWith('test/')) tests++;
  }
  if (!tests || tests > 20 || tests === files.size) throw new UnsupportedCheck();
  if (!npm) return { files };
  const lock = metadata.get('package-lock.json');
  try {
    const dependencies = npmDependencies(metadata.get('package.json'), lock);
    return { files, dependencies, lockSha256: digest(lock) };
  } catch {
    throw new UnsupportedCheck();
  }
}

export function verifyCheckResult(result) {
  requireFields(result, ['status', 'tests', 'buildSha256']);
  const { status, tests, buildSha256 } = result;
  if (
    !Number.isSafeInteger(tests) ||
    tests < 0 ||
    tests > 200 ||
    (status === 'passed' && !tests) ||
    (!['passed', 'test_failed'].includes(status)
      ? !['build_failed', 'limit'].includes(status) || tests !== 0 || buildSha256 !== undefined
      : typeof buildSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(buildSha256))
  )
    throw new UnsupportedCheck();
  return result;
}
