import {
  verifiedCatalog,
  standardDeclarations,
} from '../lambda/agentcore/checks/intent-npm-catalog.js';
import { runIntentChecks } from '../lambda/agentcore/intent-check.js';
import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { isBuiltin } from 'node:module';
import { mkdir, readFile, copyFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeCopilotRuntime } from './copilot-worker-runtime.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const source = path.join(root, 'lambda/agentcore');

// Exercise every approved entry point and its types together in the actual
// packaged guest. Never import a proposed library into the packaging process.
export async function verifyWorkerLibraries({ profile, packages }, runner) {
  const dependencies = {};
  const rows = {};
  const imports = [];
  const names = [];
  for (const [name, pin] of Object.entries(packages)) {
    if (name === 'typescript') continue;
    dependencies[name] = pin.version;
    rows['node_modules/' + name] = {
      version: pin.version,
      integrity: pin.integrity,
      dependencies: pin.dependencies,
      resolved: `https://registry.npmjs.org/${name}/-/${name}-${pin.version}.tgz`,
    };
    const id = 'library' + names.length;
    imports.push(`import * as ${id} from ${JSON.stringify(name)};`);
    names.push(id);
  }
  const sources = [
    ['package.json', JSON.stringify({ type: 'module', dependencies })],
    [
      'package-lock.json',
      JSON.stringify({
        lockfileVersion: 3,
        requires: true,
        packages: { '': { dependencies }, ...rows },
      }),
    ],
    ['src/libraries.ts', imports.join('\n') + `\nexport const libraries = [${names.join(',')}];`],
    [
      'test/libraries.test.ts',
      'import { libraries } from "../src/libraries.js";\nexport function testLibraries(){return libraries.every(lib => Object.keys(lib).length > 0);}',
    ],
  ];
  const result = await runIntentChecks(sources, { profile, runner });
  if (result.status !== 'passed' || result.tests !== 1)
    throw new Error('Packaged npm import check failed: ' + result.status);
}

// Each subprocess is its own entry point. Keep paths used by import.meta.url
// and include the prompt assets read when run-stage is first loaded.
export async function packageIntentWorker(directory) {
  const { libraries, catalog, bytes: approval } = verifiedCatalog();
  await mkdir(path.join(directory, 'prompts'), { recursive: true });
  const compiler = path.join(root, 'node_modules/typescript/lib/typescript.js');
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
    alias: { typescript: compiler, 'jsonc-parser': 'jsonc-parser/lib/esm/main.js' },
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
  await verifyWorkerLibraries(catalog, path.join(directory, 'checks/intent-check-runner.js'));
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
