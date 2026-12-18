import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { npmReview } from '../intent-npm.mjs';
import { approvalFile } from '../../lambda/agentcore/checks/intent-npm-catalog.js';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'intent npm '));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const save = (file, data) => {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), typeof data === 'string' ? data : JSON.stringify(data));
  };
  const workspace = 'lambda/agentcore/checks';
  const dependencies = { sample: '1.0.0', leaf: '1.0.0', typescript: '1.0.0' };
  const manifest = { intentLibraries: { sample: {}, leaf: {} }, dependencies };
  const packages = { [workspace]: { dependencies } };
  const info = {};
  for (const [name, version] of Object.entries(dependencies)) {
    const key = 'node_modules/' + name;
    const edge = name === 'sample' ? { dependencies: { leaf: '^1.0.0' } } : {};
    info[name] = { name, version, ...edge, type: 'module', exports: './index.js', license: 'MIT' };
    packages[key] = {
      version,
      ...edge,
      resolved: `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz`,
      integrity: 'sha512-' + hash('sha512', name, 'base64'),
    };
    save(key + '/index.js', 'throw new Error("packaging must not execute this file")');
    save(key + '/index.d.ts', 'export const value:number;');
    save(key + '/LICENSE', 'fixture');
  }
  save('node_modules/typescript/lib/typescript.js', 'compiler');
  save('node_modules/typescript/lib/lib.es2022.d.ts', 'types');
  save(approvalFile, 'previous');
  const review = (...args) => {
    save(workspace + '/package.json', manifest);
    save('package-lock.json', { lockfileVersion: 3, packages });
    for (const [name, details] of Object.entries(info))
      save('node_modules/' + name + '/package.json', details);
    return npmReview(args, dir);
  };
  return { dir, save, review, manifest, packages, info };
}

test('proposals are read-only, recording checks the reviewed bytes, and verification never repairs drift', (t) => {
  const { dir, review, save, manifest } = fixture(t);
  const recorded = () => readFileSync(join(dir, approvalFile), 'utf8');
  let proposal = review('propose');
  assert.deepEqual(proposal, review('propose'));
  assert.equal(proposal.sha256, hash('sha256', proposal.bytes));
  assert.equal(JSON.parse(proposal.bytes).packages.sample.dependencies.leaf, '^1.0.0');
  assert.doesNotMatch(proposal.bytes, /packaging must not execute/);
  assert.throws(() => review('verify'), /Unreviewed/);
  assert.throws(() => review('record'), /Expected/);
  assert.throws(() => review('record', proposal.sha256, 'other'), /Expected/);
  assert.equal(recorded(), 'previous');
  review('record', proposal.sha256);
  assert.deepEqual(review('verify'), proposal);
  for (const file of [
    'sample/index.js',
    'leaf/index.d.ts',
    'leaf/LICENSE',
    'typescript/lib/typescript.js',
    'typescript/lib/lib.es2022.d.ts',
  ]) {
    save('node_modules/' + file, 'changed');
    assert.throws(() => review('record', proposal.sha256), /changed/);
    assert.throws(() => review('verify'), /Unreviewed/);
    assert.equal(recorded(), proposal.bytes);
    proposal = review('propose');
    review('record', proposal.sha256);
  }
  delete manifest.intentLibraries.sample;
  assert.throws(() => review('verify'), /Unreviewed/);
  assert.deepEqual(Object.keys(JSON.parse(review('propose').bytes).packages), [
    'leaf',
    'typescript',
  ]);
});

test('a changed package pin needs a fresh proposal even if the bundled source is unchanged', (t) => {
  const { review, manifest, info, packages } = fixture(t);
  const original = review('propose');
  review('record', original.sha256);
  const row = packages['node_modules/sample'];
  manifest.dependencies.sample = '1.1.0';
  info.sample.version = row.version = manifest.dependencies.sample;
  row.resolved = 'https://registry.npmjs.org/sample/-/sample-1.1.0.tgz';
  row.integrity = 'sha512-' + hash('sha512', 'updated sample', 'base64');
  const updated = review('propose');
  assert.notEqual(updated.sha256, original.sha256);
  assert.throws(() => review('record', original.sha256), /changed/);
  assert.throws(() => review('verify'), /Unreviewed/);
  review('record', updated.sha256);
  assert.deepEqual(review('verify'), updated);
});

test('rejects unpinned, unapproved and non-portable inputs even at proposal time', (t) => {
  for (const change of [
    (f) => (f.manifest.dependencies.leaf = '^1.0.0'),
    (f) => delete f.manifest.intentLibraries.leaf,
    (f) => (f.packages['node_modules/leaf'].resolved = 'file:other'),
    (f) => (f.packages['node_modules/leaf'].integrity = 'invalid'),
    (f) => (f.packages['node_modules/leaf'].hasInstallScript = true),
    (f) => (f.packages['node_modules/leaf'].optionalDependencies = { external: '*' }),
    (f) => (f.manifest.intentLibraries = 'sample'),
    (f) => (f.packages['node_modules/sample/node_modules/leaf'] = {}),
    (f) => (f.packages['lambda/agentcore/node_modules/leaf'] = {}),
    (f) => (f.info.sample.dependencies = { leaf: 'latest' }),
    (f) => (f.info.leaf.version = '2.0.0'),
    (f) => (f.info.sample.scripts = { postinstall: 'unsafe' }),
    (f) => (f.info.leaf.peerDependencies = { example: '*' }),
    (f) => (f.info.sample.exports = '../other.js'),
    (f) => (f.manifest.intentLibraries.sample.include = '../'),
    (f) => {
      const file = join(f.dir, 'node_modules/sample/index.js');
      rmSync(file);
      symlinkSync('../leaf/index.js', file);
    },
  ]) {
    const f = fixture(t);
    change(f);
    assert.throws(() => f.review('propose'), /Invalid intent npm/);
  }
});
