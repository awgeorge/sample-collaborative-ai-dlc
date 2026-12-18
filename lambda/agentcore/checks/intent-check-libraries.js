// This module runs in the release packager and local tests only. The
// production runner gets the same data embedded as literals. Read trusted
// package files as text without importing any dependency code into Node.
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { checkPackages, matchesPackage } from '../../shared/platform/intent-check-npm.js';
import { digest } from '../../shared/platform/intent-checks.js';

const lock = JSON.parse(
  readFileSync(new URL('../../../package-lock.json', import.meta.url), 'utf8'),
);
export const libraries = {};
for (const name of Object.keys(checkPackages)) {
  if (!matchesPackage(name, lock.packages['node_modules/' + name]))
    throw new Error('Unexpected check dependency in release lock');
  if (name === 'typescript') continue;
  const entry = new URL(import.meta.resolve(name));
  const dir = fileURLToPath(new URL('./', entry));
  const read = (file) => readFileSync(join(dir, file), 'utf8');
  const info = JSON.parse(read('package.json'));
  if (info.name !== name || info.version !== checkPackages[name].version)
    throw new Error('Unexpected check library');
  const files = {
    'index.js': readFileSync(entry, 'utf8'),
    'index.d.ts': read(name === 'decimal.js' ? 'decimal.d.ts' : 'index.d.ts'),
  };
  if (name === 'zod') {
    for (const file of readdirSync(join(dir, 'v4'), { recursive: true }).toSorted()) {
      if (file.endsWith('.js') || file.endsWith('.d.ts'))
        files['v4/' + file.replaceAll('\\', '/')] = read(join('v4', file));
    }
  }
  libraries[name] = {
    files,
    license: read(readdirSync(dir).find((file) => /^licen[sc]e(\.md)?$/i.test(file))),
  };
}
// Bind the selected runtime bytes too, including the declaration files.
// A modified local install must never be published as the reviewed release.
if (
  digest(JSON.stringify(libraries)) !==
  '8430901e39cbb974788bf3b8e351c883c8f27638982d41d37b8e5dea61b23bac'
)
  throw new Error('Unreviewed check library content');
