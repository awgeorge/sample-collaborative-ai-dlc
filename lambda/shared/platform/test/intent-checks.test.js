import { describe, expect, it } from 'vitest';
import { runIntentChecks } from '../../../agentcore/intent-check.js';
import { checkSources, verifyCheckResult } from '../intent-checks.js';

const project = (implementation = 'a + b') => [
  ['src/math.ts', `export function add(a:number, b:number): number { return ${implementation}; }`],
  [
    'test/math.test.ts',
    `import { add } from "../src/math.js";
    export function testPositive() { return add(2,3) === 5; }
    export function testNegative() { return add(1,-1) === 0; }`,
  ],
];

describe('governed TypeScript worker', () => {
  it('builds a real project and tests the emitted modules with no guest IO', async () => {
    const sources = project();
    sources.push([
      'test/isolation.test.ts',
      `export function testIsolation() {
      return ['process','require','fetch','Deno','std','os','console'].every(key => !(key in globalThis));
    }`,
    ]);
    const result = await runIntentChecks(sources);
    expect(result).toEqual({
      status: 'passed',
      tests: 3,
      buildSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(await runIntentChecks(sources)).toEqual(result);
    expect(await runIntentChecks(project('a-b'))).toEqual({
      status: 'test_failed',
      tests: 0,
      buildSha256: expect.not.stringMatching(result.buildSha256),
    });
  });
  it('fails closed on type errors, host imports, missing test functions, false and asynchronous results', async () => {
    expect(await runIntentChecks(project('"wrong type"'))).toEqual({
      status: 'build_failed',
      tests: 0,
    });
    for (const [code, status] of [
      ['import "node:fs"; export function testHost(){return true}', 'build_failed'],
      ['export function other(){return true}', 'build_failed'],
      [
        'export function testOK(){return true} export async function testLater(){return false}',
        'build_failed',
      ],
      ['export function testOK(){return true} export const testOther=()=>false;', 'build_failed'],
      ['export function testLie(){return 1}', 'test_failed'],
      ['export function testLater(){return Promise.resolve(true)}', 'test_failed'],
      ['export function testThrow(){throw new Error("private-test-text")}', 'test_failed'],
    ]) {
      const result = await runIntentChecks([project()[0], ['test/case.test.ts', code]]);
      expect(result).toMatchObject({ status, tests: 0 });
      expect(JSON.stringify(result)).not.toContain('private-test-text');
    }
  });
  it('interrupts a nonterminating guest without reporting a pass', async () => {
    const result = await runIntentChecks([
      project()[0],
      ['test/spin.test.ts', 'export function testSpin(){while(true){}}'],
    ]);
    expect(result).toEqual({ status: 'limit', tests: 0 });
  });
  it('rejects duplicate, out of bounds and untested input and fabricated report fields', () => {
    for (const sources of [
      [],
      project().slice(0, 1),
      [...project(), project()[0]],
      ...['../data.ts', 'src/../secrets.ts', 'src/global.d.ts', 'test/skip.ts'].map((name) => [
        ...project(),
        [name, ''],
      ]),
      [...project(), ['src/big.ts', 'x'.repeat(131073)]],
    ])
      expect(() => checkSources(sources)).toThrow();
    for (const result of [
      { status: 'passed', tests: 0, buildSha256: '0'.repeat(64) },
      { status: 'passed', tests: 2 },
      { status: 'limit', tests: 0, log: 'untrusted' },
    ])
      expect(() => verifyCheckResult(result)).toThrow();
  });
});
