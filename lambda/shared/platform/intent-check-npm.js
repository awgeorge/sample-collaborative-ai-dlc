import { isDeepStrictEqual } from 'node:util';
import { requireFields } from './contracts.js';
import approval from './intent-npm-approval.json' with { type: 'json' };

// Both the controller and the guest use the exact reviewed release graph.
export const checkPackages = approval.packages;

const assert = (condition) => {
  if (!condition) throw new Error('Unsupported npm project');
};

export function matchesPackage(name, entry) {
  if (!Object.hasOwn(checkPackages, name) || !entry) return false;
  const pin = checkPackages[name];
  return (
    entry.version === pin.version &&
    entry.integrity === pin.integrity &&
    entry.resolved === `https://registry.npmjs.org/${name}/-/${name}-${pin.version}.tgz` &&
    isDeepStrictEqual(entry.dependencies, pin.dependencies)
  );
}

const metadata = ['name', 'version', 'license', 'engines', 'dependencies', 'devDependencies'];

// Accept the flat npm v3 graph only. Never resolve a range from a registry.
// The root declarations must identify the same pinned release as the lock.
export function npmDependencies(manifestText, lockText) {
  const manifest = JSON.parse(manifestText.replace(/^\uFEFF/, ''));
  const lock = JSON.parse(lockText.replace(/^\uFEFF/, ''));
  requireFields(manifest, [
    ...metadata,
    'description',
    'private',
    'type',
    'author',
    'keywords',
    'repository',
    'main',
    'types',
  ]);
  requireFields(lock, ['name', 'version', 'requires', 'lockfileVersion', 'packages']);
  assert(
    (manifest.type === undefined || manifest.type === 'module') &&
      lock.lockfileVersion === 3 &&
      lock.requires === true &&
      lock.name === manifest.name &&
      lock.version === manifest.version,
  );
  const root = lock.packages[''];
  requireFields(root, metadata);
  for (const key of ['name', 'version', 'dependencies', 'devDependencies'])
    assert(isDeepStrictEqual(root[key], manifest[key]));

  const { dependencies, devDependencies = {} } = manifest;
  requireFields(dependencies, Object.keys(checkPackages));
  requireFields(devDependencies, ['typescript']);
  const direct = Object.keys(dependencies);
  assert(direct.length && !Object.hasOwn(dependencies, 'typescript'));
  const graph = new Set([...direct, ...Object.keys(devDependencies)]);
  for (const [name, spec] of Object.entries({ ...dependencies, ...devDependencies })) {
    const { version } = checkPackages[name];
    assert([version, '^' + version, '~' + version].includes(spec));
  }
  for (const name of graph) {
    const entry = lock.packages['node_modules/' + name];
    requireFields(entry, [
      'version',
      'resolved',
      'integrity',
      'license',
      'engines',
      'funding',
      'dependencies',
      'dev',
      'bin',
    ]);
    assert(matchesPackage(name, entry));
    if (name === 'typescript') {
      assert(
        entry.dev === true &&
          isDeepStrictEqual(entry.bin, { tsc: 'bin/tsc', tsserver: 'bin/tsserver' }),
      );
    } else assert(entry.dev === undefined && entry.bin === undefined);
    for (const child of Object.keys(checkPackages[name].dependencies ?? {})) graph.add(child);
  }
  requireFields(lock.packages, ['', ...Array.from(graph, (name) => 'node_modules/' + name)]);
  return {
    dependencies: direct.toSorted(),
    libraries: [...graph].filter((name) => name !== 'typescript').toSorted(),
  };
}
