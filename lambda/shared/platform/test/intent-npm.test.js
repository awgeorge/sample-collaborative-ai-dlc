import { expect, it } from 'vitest';
import { checkSources, digest, npmProfile, UnsupportedCheck } from '../intent-checks.js';
import { npmProject } from './intent-npm-fixture.js';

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
