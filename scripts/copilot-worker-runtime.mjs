import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const cli = '@github/copilot-linux-x64';
const json = (file, value) => writeFile(file, JSON.stringify(value, null, 2) + '\n');

// Install only the standalone, lock-pinned Linux CLI, even on other build hosts.
export async function writeCopilotRuntime(directory, name) {
  const { packages } = JSON.parse(await readFile(path.join(root, 'package-lock.json'), 'utf8'));
  const entry = packages['node_modules/' + cli];
  const version = packages[''].devDependencies['@github/copilot'];
  if (entry?.version !== version || !entry.integrity?.startsWith('sha512-') || entry.dependencies)
    throw new Error('Expected a pinned standalone Copilot Linux executable');
  const runtime = {
    name,
    private: true,
    type: 'module',
    dependencies: { [cli]: version },
  };
  const binary = { ...entry };
  delete binary.optional;
  delete binary.dev;
  await json(path.join(directory, 'package.json'), runtime);
  await json(path.join(directory, 'package-lock.json'), {
    name: runtime.name,
    lockfileVersion: 3,
    requires: true,
    packages: {
      '': { name: runtime.name, dependencies: runtime.dependencies },
      ['node_modules/' + cli]: binary,
    },
  });
}
