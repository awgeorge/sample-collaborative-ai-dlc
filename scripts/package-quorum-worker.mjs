import { build } from 'esbuild';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const source = path.join(root, 'lambda/agentcore');
const cli = '@github/copilot-linux-x64';
const json = (file, value) => writeFile(file, JSON.stringify(value, null, 2) + '\n');

// The worker has no Functions, database or cloud SDK dependency. Install the
// native binary directly from its reviewed lock entry in the image, independent
// of the developer's OS and the root development dependency tree.
export async function packageQuorumWorker(directory) {
  const { packages } = JSON.parse(await readFile(path.join(root, 'package-lock.json'), 'utf8'));
  const entry = packages['node_modules/' + cli];
  const version = packages[''].devDependencies['@github/copilot'];
  if (entry?.version !== version || !entry.integrity?.startsWith('sha512-') || entry.dependencies)
    throw new Error('Expected a pinned standalone Copilot Linux executable');
  const runtime = {
    name: 'aidlc-quorum-worker',
    private: true,
    type: 'module',
    dependencies: { [cli]: version },
  };
  const binary = { ...entry };
  delete binary.optional;
  delete binary.dev;
  await mkdir(directory, { recursive: true });
  const { metafile } = await build({
    entryPoints: [path.join(source, 'quorum-worker-main.js')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    metafile: true,
    outfile: path.join(directory, 'index.js'),
  });
  if (
    Object.keys(metafile.inputs).some((name) => name.includes('node_modules/')) ||
    Object.values(metafile.outputs).some((output) =>
      output.imports.some((item) => !item.path.startsWith('node:')),
    )
  )
    throw new Error('Quorum worker must require only Node built-ins');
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
  await cp(path.join(source, 'Dockerfile.quorum'), path.join(directory, 'Dockerfile'));
  await writeFile(
    path.join(directory, '.dockerignore'),
    '*\n!package.json\n!package-lock.json\n!index.js\n',
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await packageQuorumWorker(path.join(source, '.build/quorum-worker'));
  console.log('Quorum worker context built (no image build or deployment).');
}
