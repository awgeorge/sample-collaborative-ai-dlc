import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { isBuiltin } from 'node:module';
import { mkdir, readFile, copyFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeCopilotRuntime } from './copilot-worker-runtime.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const source = path.join(root, 'lambda/agentcore');

// Each subprocess is its own entry point. Keep paths used by import.meta.url
// and include the prompt assets read when run-stage is first loaded.
export async function packageIntentWorker(directory) {
  await mkdir(path.join(directory, 'prompts'), { recursive: true });
  const entries = {
    index: 'intent-worker-main.js',
    'mcp/gateway-proxy': 'mcp/gateway-proxy.js',
    'mcp/stdio-relay': 'mcp/stdio-relay.js',
  };
  const { metafile } = await build({
    absWorkingDir: root,
    // jsonc-parser's UMD factory hides relative require calls from esbuild.
    // Bundle its static imports so lazy stage loading works outside the checkout.
    alias: { 'jsonc-parser': 'jsonc-parser/lib/esm/main.js' },
    entryPoints: Object.entries(entries).map(([out, file]) => ({
      out,
      in: path.join(source, file),
    })),
    outdir: directory,
    platform: 'node',
    target: 'node22',
    format: 'esm',
    bundle: true,
    metafile: true,
    banner: {
      js: "import{createRequire}from'node:module';const require=createRequire(import.meta.url);",
    },
    define: { 'process.env.WS_NO_BUFFER_UTIL': '"1"', 'process.env.WS_NO_UTF_8_VALIDATE': '"1"' },
  });
  if (
    Object.keys(metafile.inputs).some((name) =>
      /(?:^|\/)(?:test|azure-api|azure-broker|@azure|pg|durable-functions)(?:\/|$)/.test(name),
    ) ||
    Object.values(metafile.outputs).some((o) => o.imports.some((i) => !isBuiltin(i.path)))
  )
    throw new Error('Unexpected intent worker dependency');
  await writeCopilotRuntime(directory, 'aidlc-intent-worker');
  const assets = [
    'intent-documents.txt',
    'mcp/intent-document.py',
    'prompts/mcp-execution-annex.md',
    'prompts/invoke-dialect-annex.md',
  ];
  for (const file of assets) await copyFile(path.join(source, file), path.join(directory, file));
  await copyFile(path.join(source, 'Dockerfile.intent'), path.join(directory, 'Dockerfile'));
  const files = [
    'Dockerfile',
    'package.json',
    'package-lock.json',
    ...Object.keys(entries).map((s) => s + '.js'),
    ...assets,
  ];
  // Bind the challenge to the generated code, launcher, prompts and dependency locks.
  // This identifies the runtime inputs, independently of the OCI image digest.
  const digest = createHash('sha256');
  for (const file of files) {
    const bytes = await readFile(path.join(directory, file));
    digest.update(JSON.stringify([file, bytes.length])).update(bytes);
  }
  const version = digest.digest('hex');
  await writeFile(path.join(directory, 'runtime-version'), version + '\n');
  await writeFile(
    path.join(directory, '.dockerignore'),
    ['*', ...files.map((file) => '!' + file), '!runtime-version', ''].join('\n'),
  );
  return version;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const version = await packageIntentWorker(path.join(source, '.build/intent-worker'));
  console.log('Intent worker context built. Runtime version', version);
}
