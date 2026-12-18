import { isDeepStrictEqual } from 'node:util';
import { requireFields } from './contracts.js';

// Review these pins alongside the release lock. Project inputs can select a
// subset of this graph, never supply a package download or a build command.
export const checkPackages = {
  'ansi-regex': {
    version: '6.2.2',
    integrity:
      'sha512-Bq3SmSpyFHaWjPk8If9yc6svM8c56dB5BAtW4Qbw5jHTwwXXcTLoRMkpDJp6VL0XzlWaCHTXrkFURMYmD0sLqg==',
  },
  'decimal.js': {
    version: '10.6.0',
    integrity:
      'sha512-YpgQiITW3JXGntzdUmyUR1V812Hn8T1YVXhCu+wO3OpS4eU9l4YdD3qjyiKdV6mvV29zapkMeD390UVEf2lkUg==',
  },
  'strip-ansi': {
    version: '7.2.0',
    integrity:
      'sha512-yDPMNjp4WyfYBkHnjIRLfca1i6KMyGCtsVgoKe/z1+6vukgaENdgGBZt+ZmKPc4gavvEZ5OgHfHdrazhgNyG7w==',
    dependencies: {
      'ansi-regex': '^6.2.2',
    },
  },
  typescript: {
    version: '6.0.3',
    integrity:
      'sha512-y2TvuxSZPDyQakkFRPZHKFm+KKVqIisdg9/CZwm9ftvKXLP8NRWj38/ODjNbr43SsoXqNuAisEf1GdCxqWcdBw==',
  },
  zod: {
    version: '4.6.7',
    integrity:
      'sha512-g8W2D2kU6a8untc053fX1uVBKzM7yqAxW/3zwk83+6RyF2+SKOuV+c0wBDhUwzV1PaGapmZH+rmcUzPf+3CGwg==',
  },
};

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
