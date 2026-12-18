import { readFileSync } from 'node:fs';

// Take real entries from the root install, independently of the worker allowlist.
const { packages } = JSON.parse(
  readFileSync(new URL('../../../../package-lock.json', import.meta.url), 'utf8'),
);
export function npmProject(names = ['decimal.js', 'strip-ansi', 'zod']) {
  const entry = (name) => packages['node_modules/' + name];
  const dependencies = Object.fromEntries(names.map((name) => [name, '^' + entry(name).version]));
  const root = {
    name: 'sample-service',
    version: '1.0.0',
    dependencies,
    devDependencies: { typescript: entry('typescript').version },
  };
  const manifest = { ...root, type: 'module', private: true };
  const lock = {
    name: root.name,
    version: root.version,
    lockfileVersion: 3,
    requires: true,
    packages: { '': structuredClone(root) },
  };
  const graph = new Set([...names, 'typescript']);
  for (const name of graph) {
    lock.packages['node_modules/' + name] = {
      ...structuredClone(entry(name)),
      ...(name === 'typescript' && { dev: true }),
    };
    for (const child of Object.keys(entry(name).dependencies ?? {})) graph.add(child);
  }
  const files = () => ({
    'package.json': JSON.stringify(manifest),
    'package-lock.json': JSON.stringify(lock),
  });
  return { manifest, lock, files };
}

export const libraryProject = () => ({
  ...npmProject().files(),
  'src/price.ts': `import strip from 'strip-ansi';
    import Decimal from 'decimal.js';
    import { z } from 'zod';
    const price = z.string().regex(/^\\d+\\.\\d+$/);
    export function sum(a:string,b:string):string{
      return new Decimal(price.parse(strip(a))).plus(price.parse(strip(b))).toString();
    }`,
  'test/price.test.ts': `import {sum} from '../src/price.js';
    export function testPrice(){return sum('\\u001b[31m0.1\\u001b[0m','0.2')==='0.3';}
    export function testRejects(){try{sum('x','0.1');return false;}catch{return true;}}`,
});
