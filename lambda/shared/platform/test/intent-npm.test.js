import { checkProject } from '../intent-github-objects.js';
import { expect, it } from 'vitest';
import { checkSources, digest, npmProfile, UnsupportedCheck } from '../intent-checks.js';
import { runIntentChecks } from '../../../agentcore/intent-check.js';
import { libraryProject, npmProject } from './intent-npm-fixture.js';

const project = [
  ['src/service.ts', 'export const value = 1;'],
  ['test/service.test.ts', 'export function testValue(){return true;}'],
];
const sources = (fixture) => [...project, ...Object.entries(fixture.files())];
it('validates the exact install graph, keeping tools and transitive packages out of direct imports', () => {
  const fixture = npmProject();
  const input = sources(fixture);
  const checked = checkSources(input, npmProfile);
  expect(checked.files).toEqual(new Map(project));
  expect(checked.dependencies).toEqual(['decimal.js', 'strip-ansi', 'zod']);
  expect(checked.lockSha256).toBe(digest(fixture.files()['package-lock.json']));
  expect(() => checkSources(input)).toThrow(UnsupportedCheck);
  expect(() => checkSources(input, 'npm')).toThrow(UnsupportedCheck);
  const small = npmProject(['zod']);
  delete small.manifest.devDependencies;
  delete small.lock.packages[''].devDependencies;
  delete small.lock.packages['node_modules/typescript'];
  expect(checkSources(sources(small), npmProfile).dependencies).toEqual(['zod']);
});

it('rejects missing or duplicate package files, invalid JSON and metadata over budget', () => {
  const input = sources(npmProject());
  for (const bad of [
    project,
    input.slice(0, -1),
    [...input, input.at(-1)],
    [...project, ['package.json', '{'], input.at(-1)],
    [...project, ['package.json', ' '.repeat(131073)], input.at(-1)],
  ])
    expect(() => checkSources(bad, npmProfile)).toThrow(UnsupportedCheck);
});

it.each([
  ['script', (m) => (m.scripts = { postinstall: 'unsupported' })],
  ['workspace', (m) => (m.workspaces = ['*'])],
  ['url', (m) => (m.dependencies.zod = 'https://example.invalid/pkg')],
  ['alias', (m, p) => (m.dependencies.zod = p[''].dependencies.zod = 'npm:other@1.0.0')],
  ['mismatched selector', (m, p) => (m.dependencies.zod = p[''].dependencies.zod = '^3.0.0')],
  ['unknown name', (m, p) => (m.dependencies.other = p[''].dependencies.other = '1.0.0')],
  ['other compiler', (m, p) => (p['node_modules/typescript'].version = '5.0.0')],
  ['missing transitive package', (m, p) => delete p['node_modules/ansi-regex']],
  ['extra package', (m, p) => (p['node_modules/extra'] = p['node_modules/zod'])],
  ['changed edge', (m, p) => (p['node_modules/strip-ansi'].dependencies['ansi-regex'] = 'latest')],
  [
    'changed transitive integrity',
    (m, p) => (p['node_modules/ansi-regex'].integrity = 'sha512-invalid'),
  ],
  ['mirror', (m, p) => (p['node_modules/zod'].resolved = 'https://example.invalid/zod.tgz')],
  ['symlink', (m, p) => (p['node_modules/zod'].link = true)],
  ['lifecycle hook', (m, p) => (p['node_modules/zod'].hasInstallScript = true)],
  ['foreign bin', (m, p) => (p['node_modules/typescript'].bin.tsc = 'other')],
  ['older lock', (m, p, l) => (l.lockfileVersion = 2)],
])('rejects unsupported npm input for %s', (_, mutate) => {
  const fixture = npmProject();
  mutate(fixture.manifest, fixture.lock.packages, fixture.lock);
  expect(() => checkSources(sources(fixture), npmProfile)).toThrow(UnsupportedCheck);
});

const check = (files) => runIntentChecks(Object.entries(files), { profile: npmProfile });
it('compiles against real declarations, runs ESM dependencies in the guest and binds the lock to output', async () => {
  const files = libraryProject();
  const result = await check(files);
  expect(result).toMatchObject({ status: 'passed', tests: 2 });
  expect(await check(files)).toEqual(result);
  files['package-lock.json'] += '\n';
  const next = await check(files);
  expect(next.status).toBe('passed');
  expect(next.buildSha256).not.toBe(result.buildSha256);
  files['src/price.ts'] = files['src/price.ts'].replace('strip(a)', 'strip(123)');
  expect(await check(files)).toEqual({ status: 'build_failed', tests: 0 });
});

it.each([
  'ansi-regex',
  'zod',
  'strip-ansi/index.js',
  '../npm/strip-ansi/index.js',
  'typescript',
  'node:fs',
])('prevents direct imports of %s outside the selected dependency set', async (name) => {
  const files = { ...npmProject(['strip-ansi']).files(), ...Object.fromEntries(project) };
  files['src/service.ts'] = `import "${name}";`;
  expect(await check(files)).toEqual({ status: 'build_failed', tests: 0 });
  // This module is not loaded by the test. The build must still fail.
  files['src/service.ts'] = `// @ts-ignore\nimport "${name}";`;
  expect(await check(files)).toEqual({ status: 'build_failed', tests: 0 });
});

it('binds receipts to the original lock bytes including a UTF-8 BOM', () => {
  const files = libraryProject();
  const lock = '\uFEFF' + files['package-lock.json'];
  files['package-lock.json'] = lock;
  const entries = Object.entries(files).map(([name, content]) => [
    'workspace/' + name,
    'file',
    Buffer.from(content).toString('base64'),
  ]);
  const report = checkProject({ checks: npmProfile, repo: 'sample/service' }, false, { entries });
  expect(report.lockSha256).toEqual(digest(Buffer.from(lock)));
  expect(report.lockSha256).not.toEqual(digest(lock.slice(1)));
});
