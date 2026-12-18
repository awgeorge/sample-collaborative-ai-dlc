import { createHash } from 'node:crypto';
import { requireFields } from './contracts.js';

export const checkProfile = 'typescript-v1';
export const checkFileLimit = 100;
export const checkInputLimit = 1024 * 1024;
export const checkTimeout = 12000;
export const digest = (value) => createHash('sha256').update(value).digest('hex');

export class UnsupportedCheck extends Error {}

export const checkDocumentation = (name) =>
  /(?:^|\/)(?:readme|license|notice)$|\.(?:md|txt)$/i.test(name);

// A closed, source-only project. No build configuration, scripts, plugins,
// package resolution, ambient declarations or generated files from the host.
export function checkSources(sources) {
  if (
    !Array.isArray(sources) ||
    sources.length > checkFileLimit ||
    Buffer.byteLength(JSON.stringify(sources)) > checkInputLimit
  )
    throw new UnsupportedCheck();
  const files = new Map();
  let tests = 0;
  for (const entry of sources) {
    if (!Array.isArray(entry) || entry.length !== 2) throw new UnsupportedCheck();
    const [name, text] = entry;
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
  return files;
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
