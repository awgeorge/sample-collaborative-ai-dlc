import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import yaml from 'js-yaml';
import { candidateArtifact, publishFromActions } from '../intent-release-workflow.mjs';
import { revision } from './helpers/quorum-release.mjs';

const context = {
  repo: { owner: 'example', repo: 'project' },
  payload: { inputs: { stage: 'worker' }, repository: { id: 111, default_branch: 'main' } },
  sha: revision,
  ref: 'refs/heads/main',
  eventName: 'workflow_dispatch',
};
const workflow = yaml.load(
  readFileSync(new URL('../../.github/workflows/intent-release.yml', import.meta.url), 'utf8'),
);

test('only manual protected publication can request OIDC and the build only produces a candidate', () => {
  assert.deepEqual(Object.keys(workflow.on).toSorted(), ['push', 'workflow_dispatch']);
  assert.deepEqual(workflow.on.push, {
    paths: ['lambda/shared/platform/intent-npm-approval.json'],
  });
  assert.equal(workflow.on.workflow_dispatch.inputs.stage.default, 'prepare');
  assert.equal(workflow.on.workflow_dispatch.inputs.approved_sha256, undefined);
  assert.deepEqual(workflow.on.workflow_dispatch.inputs.stage.options, [
    'prepare',
    'worker',
    'applications',
    'readiness',
    'drain',
    'activate',
    'rollback',
    'smoke-stopped',
    'smoke-isolation',
    'smoke-active',
  ]);
  assert.deepEqual(Object.keys(workflow.on.workflow_dispatch.inputs), [
    'stage',
    'candidate_run_id',
  ]);
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  const { prepare, publish } = workflow.jobs;
  assert.equal(prepare.permissions, undefined);
  assert.equal(prepare.environment, undefined);
  assert.match(
    prepare.if,
    /\(github.event_name == 'push' \|\| inputs.stage == 'prepare'\) && github.ref == format/,
  );
  assert.match(publish.if, /^github.event_name == 'workflow_dispatch' && /);
  const build = prepare.steps.map((step) => step.run).join('\n');
  assert.match(
    build,
    /npm ci --ignore-scripts.*npm run intent:npm -- verify.*intent-npm\.test\.mjs.*intent-worker-package\.test\.mjs.*npm run package:intent-release.*sha256sum release\.json npm-approval\.json/s,
  );
  assert.doesNotMatch(JSON.stringify(prepare), /INTENT_APPROVED|secrets\.|getIDToken|id-token/);
  assert.deepEqual(publish.permissions, { contents: 'read', actions: 'read', 'id-token': 'write' });
  assert.ok(publish['runs-on'].includes('intent-release'));
  assert.equal(publish.concurrency['cancel-in-progress'], false);
  assert.match(publish.if, /INTENT_RELEASES_ENABLED == 'true'/);
  assert.match(publish.if, /inputs.stage == 'smoke-isolation'/);
  assert.match(publish.environment, /intent-worker.*intent-applications/);
  assert.match(publish.environment, /'activate' && 'intent-activation'/);
  assert.match(publish.environment, /'rollback' && 'intent-rollback'/);
  assert.match(publish.environment, /'intent-maintenance'/);
  assert.match(publish.if, /inputs.stage == 'smoke-stopped' \|\| inputs.stage == 'smoke-active'/);
  assert.match(publish.if, /'activate' && vars.INTENT_ACTIVATION_ENABLED == 'true'/);
  assert.match(publish.if, /'rollback' && vars.INTENT_ROLLBACK_ENABLED == 'true'/);
  assert.equal(publish.steps[0].with.ref, undefined);
  for (const job of [prepare, publish]) {
    assert.match(job.if, /default_branch/);
    for (const step of job.steps) {
      if (step.uses) assert.match(step.uses, /@[a-f0-9]{40}$/);
      if (step.run) execFileSync('bash', ['-n'], { input: step.run });
    }
  }
  const upload = prepare.steps.find((step) => step.uses?.startsWith('actions/upload-artifact'));
  assert.equal(upload.with.name, 'intent-${{ github.run_id }}-${{ github.run_attempt }}');
  const last = publish.steps.at(-1);
  assert.equal(
    last.env.INTENT_APPROVED_NPM_SHA256,
    "${{ (inputs.stage == 'worker' || inputs.stage == 'applications') && vars.INTENT_APPROVED_NPM_SHA256 || '' }}",
  );
  assert.equal(last.env.INTENT_APPROVED_SHA256, '${{ vars.INTENT_APPROVED_SHA256 }}');
  assert.equal(last.env.INTENT_RELEASE_BINDING, '${{ vars.INTENT_RELEASE_BINDING }}');
  assert.equal(last.env.INTENT_RELEASE_FROM, '${{ vars.INTENT_RELEASE_FROM }}');
  assert.equal(
    last.env.INTENT_JOURNAL_ANCHOR,
    "${{ inputs.stage != 'worker' && vars.INTENT_JOURNAL_ANCHOR || '' }}",
  );
  assert.equal(publish.steps.at(-2).if, "inputs.stage != 'drain'");
  for (const [stage, key] of [
    ["!= 'worker'", 'INTENT_DRAIN_BINDING'],

    ["== 'activate'", 'INTENT_ACTIVATION_ENABLED'],
    ["== 'rollback'", 'INTENT_ROLLBACK_ENABLED'],
  ])
    assert.equal(last.env[key], '${{ inputs.stage ' + stage + ' && vars.' + key + " || '' }}");
  assert.equal(
    last.env.INTENT_SOURCE_BINDING,
    "${{ (inputs.stage == 'applications' || inputs.stage == 'rollback') && vars.INTENT_SOURCE_BINDING || '' }}",
  );
  assert.equal(last.env.INTENT_CANDIDATE_REVISION, '${{ steps.candidate.outputs.revision }}');
  assert.equal(publish.steps.at(-2).with.name, '${{ steps.candidate.outputs.name }}');
});

test('accepts the same-revision intent candidate from the successful default branch attempt only', async () => {
  const data = {
    path: '.github/workflows/intent-release.yml',
    event: 'workflow_dispatch',
    conclusion: 'success',
    head_repository: { id: 111 },
    head_branch: 'main',
    head_sha: revision,
    run_attempt: 2,
  };
  const check = (changes, runId = '123', stage = 'worker') =>
    candidateArtifact(
      {
        rest: {
          actions: {
            getWorkflowRun: async (params) => {
              assert.deepEqual(params, { ...context.repo, run_id: 123 });
              return { data: { ...data, ...changes } };
            },
          },
        },
      },
      { ...context, payload: { ...context.payload, inputs: { stage } } },
      runId,
    );
  assert.deepEqual(await check({}), { name: 'intent-123-2', revision });
  assert.deepEqual(await check({ event: 'push' }), { name: 'intent-123-2', revision });
  for (const change of [
    { head_sha: 'b'.repeat(40) },
    { head_repository: { id: 222 } },
    { head_branch: 'feature' },
    { conclusion: 'failure' },
    { path: '.github/workflows/other.yml' },
  ])
    await assert.rejects(check({ event: 'push', ...change }), /successful Intent/);
  for (const stage of ['prepare', 'recover', 'restore'])
    await assert.rejects(check({}, '123', stage), /Unknown/);
  for (const stage of [
    'worker',
    'applications',
    'readiness',
    'drain',
    'activate',
    'rollback',
    'smoke-stopped',
    'smoke-isolation',
    'smoke-active',
  ]) {
    const historical = { head_sha: 'b'.repeat(40) };
    if (['worker', 'applications'].includes(stage)) {
      await assert.rejects(check(historical, '123', stage), /successful Intent/);
    } else {
      assert.deepEqual(await check(historical, '123', stage), {
        name: 'intent-123-2',
        revision: historical.head_sha,
      });
    }
    for (const change of [
      { path: 'other.yml' },
      { event: 'pull_request' },
      { conclusion: 'cancelled' },
      { head_repository: { id: 222 } },
      { head_branch: 'feature' },
      { run_attempt: 0 },
    ])
      await assert.rejects(check(change, '123', stage), /successful Intent/);
  }
  await assert.rejects(check({}, '1/other'), /run ID/);
});

test('requests the Entra assertion lazily and reports only the verified release receipt', async () => {
  const env = {
    RUNNER_TEMP: '/runner-temp',
    INTENT_CANDIDATE_REVISION: revision,
    INTENT_APPROVED_SHA256: 'b'.repeat(64),
    INTENT_APPROVED_NPM_SHA256: 'c'.repeat(64),
    INTENT_RELEASE_BINDING: JSON.stringify({ prefix: 'aidlctest' }),
  };
  const failures = [],
    summaries = [],
    audiences = [];
  const core = {
    setFailed: (message) => failures.push(message),
    getIDToken: async (audience) => {
      audiences.push(audience);
      return 'fixture-assertion';
    },
    summary: {
      addHeading() {
        return this;
      },
      addCodeBlock(value) {
        summaries.push(JSON.parse(value));
        return this;
      },
      async write() {},
    },
  };
  const receipt = { stage: 'worker', revision };
  await publishFromActions(core, context, env, async (options) => {
    assert.deepEqual(audiences, []);
    assert.equal(options.approvedHash, env.INTENT_APPROVED_SHA256);
    assert.equal(options.env.INTENT_APPROVED_NPM_SHA256, env.INTENT_APPROVED_NPM_SHA256);
    assert.equal(options.revision, revision);
    assert.equal(options.directory, '/runner-temp/intent-candidate');
    assert.equal(options.stage, 'worker');
    assert.equal(await options.getAssertion(), 'fixture-assertion');
    return receipt;
  });
  assert.deepEqual(failures, []);
  assert.deepEqual(audiences, ['api://AzureADTokenExchange']);
  assert.deepEqual(summaries, [receipt]);

  let attempts = 0;
  const fail = async () => {
    attempts++;
    throw new Error('sensitive response');
  };
  await publishFromActions(core, { ...context, eventName: 'push' }, env, fail);
  await publishFromActions(core, { ...context, ref: 'refs/heads/topic' }, env, fail);
  await publishFromActions(core, context, { ...env, INTENT_APPROVED_SHA256: '' }, fail);
  await publishFromActions(
    core,
    context,
    { ...env, INTENT_CANDIDATE_REVISION: 'b'.repeat(40) },
    fail,
  );
  await publishFromActions(core, context, env, fail);
  assert.equal(attempts, 1);
  assert.equal(failures.length, 5);
  for (const stage of ['readiness', 'drain', 'activate', 'rollback']) {
    const maintenance = { ...context, payload: { ...context.payload, inputs: { stage } } };
    await publishFromActions(
      core,
      maintenance,
      { ...env, INTENT_CANDIDATE_REVISION: 'b'.repeat(40) },
      fail,
    );
    await publishFromActions(core, { ...maintenance, ref: 'refs/heads/topic' }, env, fail);
  }
  assert.equal(attempts, 5);
  assert.equal(failures.length, 13);
  assert.doesNotMatch(failures.join(' '), /sensitive response|fixture-assertion/);
  assert.deepEqual(summaries, [receipt]);
});
