import { writeCopilotRuntime } from './copilot-worker-runtime.mjs';
import { build } from 'esbuild';
import { cp, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const source = path.join(root, 'lambda/agentcore');
// The worker has no Functions, database or cloud SDK dependency. Install the
// native binary directly from its reviewed lock entry in the image, independent
// of the developer's OS and the root development dependency tree.
export async function packageQuorumWorker(directory) {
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
  await writeCopilotRuntime(directory, 'aidlc-quorum-worker');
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
