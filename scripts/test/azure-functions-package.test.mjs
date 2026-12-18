import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  packageAzureFunctions,
  packageIntentBroker,
  packageIntentFunctions,
} from '../package-azure-functions.mjs';

test('Flex ZIPs load in isolation, with locked dependencies and separate registrations', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'azure functions '));
  t.after(() => rm(root, { recursive: true, force: true }));
  const output = path.join(root, 'packages');
  await mkdir(path.join(output, 'azure-api'), { recursive: true });
  await writeFile(path.join(output, 'azure-api', 'local.settings.json'), 'must stay outside');
  const packages = await packageAzureFunctions(output);
  assert.deepEqual(Object.keys(packages).toSorted(), ['azure-api', 'azure-broker', 'azure-quorum']);
  assert.deepEqual(JSON.parse(await readFile(path.join(output, 'sha256.json'))), packages);
  const privateOutput = path.join(root, 'intent');
  const intents = await packageIntentFunctions(privateOutput);
  assert.deepEqual(Object.keys(intents).toSorted(), [
    'azure-intent-broker',
    'azure-intent-controller',
    'azure-intent-gateway',
  ]);
  assert.deepEqual(JSON.parse(await readFile(path.join(privateOutput, 'sha256.json'))), intents);
  const broker = await packageIntentBroker(path.join(root, 'broker'));
  assert.deepEqual(broker, { 'azure-intent-broker': intents['azure-intent-broker'] });
  for (const [target, digest] of Object.entries({ ...packages, ...intents })) {
    const file = path.join(
      target.startsWith('azure-intent-') ? privateOutput : output,
      target,
      'released-package.zip',
    );
    assert.equal(
      createHash('sha256')
        .update(await readFile(file))
        .digest('hex'),
      digest,
    );
    const cwd = path.join(root, target);
    execFileSync('unzip', ['-q', file, '-d', cwd]);
    const files = await readdir(cwd);
    assert.equal(files.includes('local.settings.json'), false);
    assert.equal(files.includes('host.js'), target === 'azure-quorum');
    assert.equal(JSON.parse(await readFile(path.join(cwd, 'host.json'))).version, '2.0');
    const { main, dependencies } = JSON.parse(await readFile(path.join(cwd, 'package.json')));
    assert.equal(main, target === 'azure-quorum' ? 'host.js' : 'index.js');
    assert.equal(
      'durable-functions' in dependencies,
      ['azure-api', 'azure-intent-controller'].includes(target),
    );
    const modules = await readdir(path.join(cwd, 'node_modules'));
    for (const name of ['@aws-sdk', 'gremlin', '@github', 'vitest', '@aidlc'])
      assert.ok(!modules.includes(name));
    const code = await readFile(path.join(cwd, 'index.js'), 'utf8');
    assert.equal(code.includes('intent-copilot-redemption"'), target === 'azure-intent-broker');
    assert.equal(
      code.includes('await startIntentController(process.env)'),
      target === 'azure-intent-controller',
    );
    assert.equal(
      code.includes('await startIntentGateway(process.env)'),
      target === 'azure-intent-gateway',
    );
    if (target.startsWith('azure-intent-')) assert.ok(!code.includes('"platform-api"'));
    assert.equal(code.includes('quorum-model"'), target === 'azure-quorum');
    assert.equal(code.includes('copilot-consent"'), target === 'azure-broker');
    await readFile(path.join(cwd, 'migrations/020-quorum-dispatch.sql'));
    await readFile(path.join(cwd, 'migrations/021-intent-jobs.sql'));
    await readFile(path.join(cwd, 'policies/space.cedar'));
    // No checkout dependencies or ambient credentials in the child.
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
      import assert from 'node:assert/strict';
      import {readFileSync} from 'node:fs';
      const {main,name,dependencies} = JSON.parse(readFileSync('package.json'));
      for (const pkg of Object.keys(dependencies))
        await import(pkg === '@cedar-policy/cedar-wasm' ? pkg + '/nodejs' : pkg);
      if(name.startsWith('aidlc-azure-intent-')){
        await import('./'+main);
        const role=name.split('-').at(-1);
        process.env['AZURE_INTENT_'+role.toUpperCase()+'_ENABLED']='true';
        await assert.rejects(import('./'+main+'?incomplete'),new RegExp('private intent '+role));
      }else if (name === 'aidlc-azure-quorum') {
        await import('./'+main);
        process.env.AZURE_QUORUM_ENABLED='true';
        await assert.rejects(import('./'+main+'?incomplete'), /private Quorum host/);
      } else {
        await assert.rejects(import('./'+main), /PLATFORM_PROVIDER/);
      }
    `,
      ],
      { cwd, env: {} },
    );
  }
});
