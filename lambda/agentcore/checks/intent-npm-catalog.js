// Offline release inputs only. Project manifests never select files on the
// host. Read reviewed ESM and declarations as data without evaluating them.
import { hash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

export const approvalFile = 'lambda/shared/platform/intent-npm-approval.json';
const workspace = 'lambda/agentcore/checks';
const root = fileURLToPath(new URL('../../../', import.meta.url));
const sha = (bytes) => hash('sha256', bytes);
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));
const ensure = (valid, reason = 'expected regular, bounded ESM files and declarations') => {
  if (!valid) throw new Error('Invalid intent npm release input, ' + reason);
};
const segment = /^[a-z0-9][a-z0-9_-]*(?:\.[a-z0-9_-]+)*$/;
const compiler = 'typescript';

function regularFile(dir, file) {
  const target = join(dir, file);
  const stat = lstatSync(target);
  ensure(stat.isFile() && stat.nlink === 1 && realpathSync(target) === target);
  return readFileSync(target);
}

export function standardDeclarations(dir) {
  return readdirSync(dir)
    .filter((file) => /^lib\.(?:es|decorators)[\w.]+\.d\.ts$/.test(file))
    .toSorted();
}

function compilerDigest(dir) {
  const lib = join(dir, 'lib');
  const names = standardDeclarations(lib);
  ensure(names.includes('lib.es2022.d.ts'));
  return sha(
    JSON.stringify(['typescript.js', ...names].map((name) => [name, sha(regularFile(lib, name))])),
  );
}

function library(dir, info, policy) {
  ensure(
    policy &&
      typeof policy === 'object' &&
      !Array.isArray(policy) &&
      Object.keys(policy).every((k) => k === 'include'),
  );
  const exports = info.exports?.['.'] ?? info.exports;
  const entry = typeof exports === 'string' ? exports : exports?.import;
  ensure(
    typeof entry === 'string' &&
      /^\.\/[\w-]+\.m?js$/.test(entry) &&
      (entry.endsWith('.mjs') || info.type === 'module'),
  );
  const types = entry.replace(/\.m?js$/, '.d.ts');
  const read = (file) =>
    new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(regularFile(dir, file));
  const files = { 'index.js': read(entry), 'index.d.ts': read(types) };
  if (policy.include !== undefined) {
    const folder = policy.include;
    ensure(typeof folder === 'string' && segment.test(folder));
    const subtree = join(dir, folder);
    ensure(lstatSync(subtree).isDirectory());
    for (const file of readdirSync(subtree, { recursive: true }).toSorted()) {
      if (file.endsWith('.js') || file.endsWith('.d.ts')) {
        const path = folder + '/' + file.replaceAll('\\', '/');
        ensure(path.split('/').every((part) => /^[\w-][\w.-]*$/.test(part)));
        files[path] = read(path);
      }
    }
  }
  const license = readdirSync(dir)
    .toSorted()
    .find((file) => /^licen[sc]e(\.md)?$/i.test(file));
  ensure(license && Object.keys(files).length <= 512);
  const content = { files, license: read(license) };
  const bytes = JSON.stringify(content);
  ensure(Buffer.byteLength(bytes) <= 4 * 1024 * 1024);
  return { content, pin: { entry, types, ...policy, sha256: sha(bytes) } };
}

export function proposeCatalog(directory = root) {
  const base = realpathSync(directory);
  const manifest = readJson(join(base, workspace, 'package.json'));
  const lock = readJson(join(base, 'package-lock.json'));
  const requested = manifest.intentLibraries;
  ensure(
    lock.lockfileVersion === 3 &&
      requested &&
      typeof requested === 'object' &&
      !Array.isArray(requested) &&
      isDeepStrictEqual(lock.packages[workspace]?.dependencies, manifest.dependencies),
    'check intentLibraries and the workspace lock',
  );
  const names = Object.keys(requested);
  ensure(
    names.length > 0 && names.length <= 32 && !names.includes(compiler),
    'select 1 to 32 runtime libraries excluding TypeScript',
  );
  const libraries = {};
  const packages = {};
  for (const name of [...names, compiler].toSorted()) {
    ensure(
      segment.test(name) && name !== 'constructor' && Object.hasOwn(manifest.dependencies, name),
      'expected a directly pinned, unscoped package',
    );
    const key = 'node_modules/' + name;
    const dir = resolve(base, key);
    const row = lock.packages[key];
    const version = manifest.dependencies[name];
    ensure(
      typeof version === 'string' &&
        /^\d+\.\d+\.\d+$/.test(version) &&
        row?.version === version &&
        row.resolved === `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz` &&
        typeof row.integrity === 'string' &&
        /^sha512-[a-zA-Z0-9+/]{86}==$/.test(row.integrity) &&
        !row.hasInstallScript &&
        !row.peerDependencies &&
        !row.optionalDependencies &&
        !row.bundleDependencies &&
        !row.bundledDependencies &&
        !row.link &&
        !row.optional &&
        !row.peer &&
        !row.inBundle,
      `check registry, version, integrity and dependency flags for ${name}`,
    );
    // The release and the guest use exactly one flattened dependency graph.
    ensure(
      !Object.keys(lock.packages).some(
        (path) =>
          [workspace, 'lambda/agentcore', 'lambda'].some((parent) => path === parent + '/' + key) ||
          path.startsWith(key + '/node_modules/'),
      ),
      `expected a flat lock for ${name}`,
    );
    const info = JSON.parse(regularFile(dir, 'package.json'));
    ensure(
      info.name === name &&
        info.version === version &&
        typeof info.license === 'string' &&
        /^[A-Za-z0-9 .()+-]{1,100}$/.test(info.license) &&
        !['preinstall', 'install', 'postinstall', 'prepare'].some((hook) =>
          Object.hasOwn(info.scripts ?? {}, hook),
        ) &&
        (name === compiler || (!row.bin && !info.bin)) &&
        !info.peerDependencies &&
        !info.optionalDependencies &&
        !info.bundleDependencies &&
        !info.bundledDependencies &&
        !info.gypfile &&
        !info.workspaces &&
        (info.dependencies === undefined ||
          (info.dependencies &&
            typeof info.dependencies === 'object' &&
            !Array.isArray(info.dependencies))) &&
        isDeepStrictEqual(row.dependencies, info.dependencies),
      `check installed metadata, lifecycle scripts and dependency edges for ${name}`,
    );
    const dependencies = {};
    for (const child of Object.keys(info.dependencies ?? {}).toSorted()) {
      const v = manifest.dependencies[child];
      const spec = info.dependencies[child];
      ensure(
        names.includes(child) && [v, '^' + v, '~' + v].includes(spec),
        `unapproved dependency or selector in ${name}`,
      );
      dependencies[child] = spec;
    }
    const pin = {
      version,
      integrity: row.integrity,
      license: info.license,
      ...(info.dependencies && { dependencies }),
    };
    if (name === compiler) pin.sha256 = compilerDigest(dir);
    else {
      const result = library(dir, info, requested[name]);
      libraries[name] = result.content;
      Object.assign(pin, result.pin);
    }
    packages[name] = pin;
  }
  ensure(Buffer.byteLength(JSON.stringify(libraries)) <= 8 * 1024 * 1024);
  const catalog = { version: 1, profile: 'typescript-npm-v1', packages };
  const bytes = JSON.stringify(catalog, null, 2) + '\n';
  ensure(Buffer.byteLength(bytes) <= 128 * 1024, 'catalog exceeds 128 KiB');
  return { libraries, catalog, bytes, sha256: sha(bytes) };
}

export function verifiedCatalog(directory = root) {
  const proposal = proposeCatalog(directory);
  if (regularFile(realpathSync(directory), approvalFile).toString('utf8') !== proposal.bytes)
    throw new Error('Unreviewed intent npm catalog. Run npm run intent:npm -- propose');
  return proposal;
}
