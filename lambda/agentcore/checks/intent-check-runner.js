import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import variant from '@jitl/quickjs-singlefile-cjs-release-sync';
import { newQuickJSWASMModuleFromVariant } from 'quickjs-emscripten-core';
import { libraries } from './intent-check-libraries.js';
import { checkPackages } from '../../shared/platform/intent-check-npm.js';
import { checkSources, digest } from '../../shared/platform/intent-checks.js';

// The compiler and the guest share one resolver. Project files may import
// direct packages by name only. Library imports stay inside their own
// directory or follow the library's reviewed edges (never project files).
function npmResolver(dependencies) {
  return (base, name) => {
    const owner = base.startsWith('npm/') ? base.split('/')[1] : undefined;
    const allowed = owner ? Object.keys(checkPackages[owner].dependencies ?? {}) : dependencies;
    if (allowed.includes(name)) return 'npm/' + name + '/index.js';
    if (!/^\.{1,2}\//.test(name) || !name.endsWith('.js')) return;
    const target = path.posix.join(path.posix.dirname(base), name);
    if (owner ? target.startsWith('npm/' + owner + '/') : /^(?:src|test)\//.test(target))
      return target;
  };
}

// The compiler only sees these virtual files. Even triple-slash references
// and imports cannot turn repository input into host filesystem reads.
function build(sources, profile) {
  const { files, dependencies, libraries: packages, lockSha256 } = checkSources(sources, profile);
  const roots = [...files.keys()];
  const dir = path.dirname(ts.getDefaultLibFilePath({}));
  for (const file of readdirSync(dir)) {
    if (/^lib\.(?:es|decorators)[\w.]+\.d\.ts$/.test(file))
      files.set('lib/' + file, readFileSync(path.join(dir, file), 'utf8'));
  }
  const modules = new Map();
  const tests = [];
  const guestLibraries = new Map();
  const resolve = dependencies && npmResolver(dependencies);
  if (resolve) {
    if (ts.version !== checkPackages.typescript.version) return;
    for (const name of packages) {
      for (const [file, code] of Object.entries(libraries[name].files)) {
        const id = 'npm/' + name + '/' + file;
        if (file.endsWith('.d.ts')) files.set(id, code);
        else guestLibraries.set(id, code);
      }
    }
  }
  // A diagnostic suppression in an untested file must never authorize an
  // undeclared import. Keep this policy independent of TypeScript errors.
  let unsupportedImport = false;
  const program = ts.createProgram(
    roots,
    {
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      target: ts.ScriptTarget.ES2022,
      strict: true,
      types: [],
      skipLibCheck: true,
      noEmitOnError: true,
      noUncheckedSideEffectImports: true,
      noCheck: false,
      newLine: ts.NewLineKind.LineFeed,
    },
    {
      ...(resolve && {
        resolveModuleNames: (names, base) =>
          names.map((name) => {
            const id = resolve(base, name);
            if (!id) {
              unsupportedImport = true;
              return;
            }
            const library = id.startsWith('npm/');
            const resolvedFileName = id.slice(0, -3) + (library ? '.d.ts' : '.ts');
            if (files.has(resolvedFileName))
              return {
                resolvedFileName,
                extension: library ? ts.Extension.Dts : ts.Extension.Ts,
                isExternalLibraryImport: library,
              };
            unsupportedImport = true;
          }),
      }),
      getSourceFile: (name, version) =>
        files.has(name) ? ts.createSourceFile(name, files.get(name), version) : undefined,
      getDefaultLibFileName: () => 'lib/lib.es2022.d.ts',
      getCurrentDirectory: () => '',
      getCanonicalFileName: (name) => name,
      getNewLine: () => '\n',
      useCaseSensitiveFileNames: () => true,
      fileExists: (name) => files.has(name),
      readFile: (name) => files.get(name),
      writeFile: (name, code) => modules.set(name, code),
    },
  );
  if (program.emit().emitSkipped || unsupportedImport || modules.size !== roots.length) return;
  const checker = program.getTypeChecker();
  for (const name of roots.filter((n) => n.startsWith('test/'))) {
    const source = program.getSourceFile(name);
    const module = checker.getSymbolAtLocation(source);
    if (!module) return;
    // Reject unsupported test exports even if another test is runnable.
    // Filtering out async tests or aliases would silently shrink coverage.
    const functions = checker
      .getExportsOfModule(module)
      .filter((fn) => /^test[A-Z_]\w*$/.test(fn.name));
    if (!functions.length) return;
    for (const fn of functions) {
      const node = fn.valueDeclaration;
      if (
        !node ||
        !ts.isFunctionDeclaration(node) ||
        node.getSourceFile() !== source ||
        node.name?.text !== fn.name ||
        !node.body ||
        node.asteriskToken ||
        node.parameters.length ||
        node.modifiers?.length !== 1 ||
        node.modifiers[0].kind !== ts.SyntaxKind.ExportKeyword
      )
        return;
      tests.push([name.replace(/\.ts$/, '.js'), fn.name]);
    }
  }
  if (tests.length > 200) return;
  for (const [name, code] of guestLibraries) modules.set(name, code);
  return { modules, tests, resolve, lockSha256 };
}

const unresolved = () => ({ error: new Error('Unresolved module') });

// Never evaluate emitted JavaScript in Node. The guest sees no host objects,
// IO, timers, imports outside this build, process, or result-reporting API.
async function test({ modules, tests, resolve, lockSha256 }) {
  const engine = await newQuickJSWASMModuleFromVariant(variant);
  const ctx = engine.newContext();
  const runtime = ctx.runtime;
  const deadline = performance.now() + 2000;
  runtime.setMemoryLimit(32 * 1024 * 1024);
  runtime.setMaxStackSize(512 * 1024);
  runtime.setInterruptHandler(() => performance.now() >= deadline);
  runtime.setModuleLoader(
    (name) => modules.get(name) ?? unresolved(),
    resolve
      ? (base, name) => (base.startsWith('case-') ? name : (resolve(base, name) ?? unresolved()))
      : undefined,
  );
  const buildSha256 = digest(JSON.stringify(resolve ? [lockSha256, ...modules] : [...modules]));
  let passed = 0;
  try {
    for (const [name, fn] of tests) {
      const result = ctx.evalCode(
        `import { ${fn} } from "${name}"; export const ok = ${fn}();`,
        'case-' + passed + '.js',
        { type: 'module' },
      );
      if (result.error) {
        result.error.dispose();
        break;
      }
      const ok = ctx.getProp(result.value, 'ok');
      const success = ctx.eq(ok, ctx.true);
      ok.dispose();
      result.value.dispose();
      if (!success || runtime.hasPendingJob()) break;
      passed++;
    }
    if (performance.now() >= deadline) return { status: 'limit', tests: 0 };
    return {
      status: passed === tests.length ? 'passed' : 'test_failed',
      tests: passed,
      buildSha256,
    };
  } finally {
    ctx.dispose();
  }
}

process.once('message', async ({ sources, profile }) => {
  try {
    const result = build(sources, profile);
    process.send(result ? await test(result) : { status: 'build_failed', tests: 0 });
  } catch {
    process.send({ status: 'build_failed', tests: 0 });
  }
});
