import {
  verifiedCatalog,
  standardDeclarations,
} from '../lambda/agentcore/checks/intent-npm-catalog.js';
import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { createRequire, isBuiltin } from 'node:module';
import { mkdir, readFile, copyFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeCopilotRuntime } from './copilot-worker-runtime.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const source = path.join(root, 'lambda/agentcore');

// Each subprocess is its own entry point. Keep paths used by import.meta.url
// and include the prompt assets read when run-stage is first loaded.
export async function packageIntentWorker(directory) {
  const { libraries, bytes: approval } = verifiedCatalog();
  await mkdir(path.join(directory, 'prompts'), { recursive: true });
  const compiler = createRequire(path.join(source, 'checks/package.json')).resolve('typescript');
  const entries = {
    index: 'intent-worker-main.js',
    'checks/intent-check-runner': 'checks/intent-check-runner.js',
    'mcp/gateway-proxy': 'mcp/gateway-proxy.js',
    'mcp/stdio-relay': 'mcp/stdio-relay.js',
  };
  const { metafile } = await build({
    absWorkingDir: root,
    // jsonc-parser's UMD factory hides relative require calls from esbuild.
    // Bundle its static imports so lazy stage loading works outside the checkout.
    alias: { 'jsonc-parser': 'jsonc-parser/lib/esm/main.js' },
    // TypeScript probes an optional debugger dependency. The check subprocess
    // runs without an inspector or source maps. Keep the external import ban.
    plugins: [
      {
        name: 'embedded-check-libraries',
        setup(builder) {
          builder.onLoad({ filter: /[/\\]intent-check-libraries\.js$/ }, () => ({
            contents: 'export const libraries = ' + JSON.stringify(libraries),
          }));
        },
      },
      {
        name: 'no-compiler-debugger',
        setup(builder) {
          builder.onResolve({ filter: /^source-map-support$/ }, ({ importer }) =>
            importer === compiler ? { path: 'debugger', namespace: 'disabled' } : undefined,
          );
          builder.onLoad({ filter: /^debugger$/, namespace: 'disabled' }, () => ({
            contents: 'export function install() {}',
          }));
        },
      },
    ],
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
      js: "import{createRequire}from'node:module';const require=createRequire(import.meta.url);const __filename=require('node:url').fileURLToPath(import.meta.url);const __dirname=require('node:path').dirname(__filename);",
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
  // Bundled TypeScript locates its standard library beside its entry point.
  const lib = path.dirname(compiler);
  const declarations = standardDeclarations(lib);
  await writeFile(path.join(directory, 'checks/npm-approval.json'), approval);
  for (const file of declarations)
    await copyFile(path.join(lib, file), path.join(directory, 'checks', file));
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
    'checks/npm-approval.json',
    ...Object.keys(entries).map((s) => s + '.js'),
    ...declarations.map((file) => 'checks/' + file),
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
