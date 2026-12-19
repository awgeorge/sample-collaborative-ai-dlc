import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import yaml from 'js-yaml';
import { candidateArtifact, publishFromActions } from '../quorum-release-workflow.mjs';
import { revision } from './helpers/quorum-release.mjs';

const context = {
  repo: { owner: 'example', repo: 'project' },
  payload: { inputs: { stage: 'worker' }, repository: { id: 111, default_branch: 'main' } },
  sha: revision,
  ref: 'refs/heads/main',
  eventName: 'workflow_dispatch',
};
const workflow = yaml.load(
  readFileSync(new URL('../../.github/workflows/quorum-release.yml', import.meta.url), 'utf8'),
);

test('only manual protected publication can request OIDC and the build only produces a candidate', () => {
  assert.deepEqual(Object.keys(workflow.on), ['workflow_dispatch']);
  assert.equal(workflow.on.workflow_dispatch.inputs.stage.default, 'prepare');
  assert.equal(workflow.on.workflow_dispatch.inputs.approved_sha256, undefined);
  assert.deepEqual(workflow.on.workflow_dispatch.inputs.stage.options, [
    'prepare',
    'worker',
    'applications',
    'recover',
    'rollback',
    'history',
    'reconcile',
    'readiness',
    'restore',
    'smoke-stopped',
    'smoke-isolation',
    'activate',
    'smoke-active',
    'deactivate',
  ]);
  assert.deepEqual(Object.keys(workflow.on.workflow_dispatch.inputs), [
    'stage',
    'candidate_run_id',
  ]);
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  const { prepare, publish } = workflow.jobs;
  assert.equal(prepare.permissions, undefined);
  assert.equal(prepare.environment, undefined);
  assert.deepEqual(publish.permissions, { contents: 'read', actions: 'read', 'id-token': 'write' });
  assert.ok(publish['runs-on'].includes('quorum-release'));
  assert.equal(publish.concurrency['cancel-in-progress'], false);
  assert.match(publish.if, /QUORUM_RELEASES_ENABLED == 'true'/);
  assert.match(publish.if, /inputs.stage == 'smoke-isolation'/);
  assert.match(publish.environment, /quorum-worker.*quorum-applications/);
  assert.match(publish.if, /inputs.stage == 'recover'/);
  assert.match(publish.if, /inputs.stage == 'rollback'/);
  assert.match(publish.if, /inputs.stage == 'history'/);
  assert.match(publish.if, /inputs.stage == 'reconcile'/);
  assert.match(publish.if, /inputs.stage == 'smoke-stopped'/);
  assert.equal(publish.steps[0].with.ref, undefined);
  for (const job of [prepare, publish]) {
    assert.match(job.if, /default_branch/);
    for (const step of job.steps) {
      if (step.uses) assert.match(step.uses, /@[a-f0-9]{40}$/);
      if (step.run) execFileSync('bash', ['-n'], { input: step.run });
    }
  }
  const upload = prepare.steps.find((step) => step.uses?.startsWith('actions/upload-artifact'));
  assert.equal(upload.with.name, 'quorum-${{ github.run_id }}-${{ github.run_attempt }}');
  const last = publish.steps.at(-1);
  assert.equal(last.env.QUORUM_APPROVED_SHA256, '${{ vars.QUORUM_APPROVED_SHA256 }}');
  assert.equal(last.env.QUORUM_RELEASE_BINDING, '${{ vars.QUORUM_RELEASE_BINDING }}');
  assert.equal(last.env.QUORUM_RELEASE_FROM, '${{ vars.QUORUM_RELEASE_FROM }}');
  assert.equal(
    last.env.QUORUM_JOURNAL_ANCHOR,
    "${{ inputs.stage != 'worker' && vars.QUORUM_JOURNAL_ANCHOR || '' }}",
  );
  assert.equal(last.env.QUORUM_CANDIDATE_REVISION, '${{ steps.candidate.outputs.revision }}');
  assert.equal(publish.steps.at(-2).if, "inputs.stage != 'deactivate'");
  assert.equal(publish.steps.at(-2).with.name, '${{ steps.candidate.outputs.name }}');
});

test('managed Quorum startup requires a second opt-in, and shutdown and smoke keep the protected environment', () => {
  const { publish } = workflow.jobs;
  assert.match(
    publish.if,
    /inputs.stage == 'activate' && vars.QUORUM_ACTIVATION_ENABLED == 'true'/,
  );
  assert.match(
    publish.environment,
    /\(inputs.stage == 'activate' \|\| inputs.stage == 'deactivate' \|\| inputs.stage == 'smoke-active' \|\| inputs.stage == 'smoke-isolation'\) && 'quorum-activation'/,
  );
  const { env } = publish.steps.at(-1);
  assert.equal(
    env.QUORUM_ACTIVATION_ENABLED,
    "${{ inputs.stage == 'activate' && vars.QUORUM_ACTIVATION_ENABLED || '' }}",
  );
  assert.match(
    env.QUORUM_ACTIVATION_BINDING,
    /inputs.stage == 'smoke-isolation'.*vars.QUORUM_ACTIVATION_BINDING/,
  );
});

test('pool restoration requires the separate protected environment and a second opt-in', () => {
  const { publish } = workflow.jobs;
  assert.match(
    publish.if,
    /inputs.stage == 'restore' && vars.QUORUM_POOL_RESTORE_ENABLED == 'true'/,
  );
  assert.match(publish.if, /inputs.stage == 'readiness' \|\|/);
  assert.match(
    publish.environment,
    /\(inputs.stage == 'restore' \|\| inputs.stage == 'readiness'\) && 'quorum-pool-restore'/,
  );
  const setup = publish.steps.find((step) => step.uses?.startsWith('hashicorp/setup-terraform@'));
  assert.equal(setup.if, "inputs.stage == 'restore' || inputs.stage == 'readiness'");
  assert.equal(setup.with.terraform_wrapper, false);
  const { env } = publish.steps.at(-1);
  assert.equal(
    env.QUORUM_POOL_RESTORE_ENABLED,
    "${{ inputs.stage == 'restore' && vars.QUORUM_POOL_RESTORE_ENABLED || '' }}",
  );
  for (const name of ['QUORUM_RESTORE_BACKEND', 'QUORUM_RESTORE_TFVARS'])
    assert.equal(
      env[name],
      "${{ (inputs.stage == 'restore' || inputs.stage == 'readiness') && vars." +
        name +
        " || '' }}",
    );
});

test('ZIP recovery, rollback, history and reconciliation select the protected ZIP environment without Terraform', () => {
  const { publish } = workflow.jobs;
  assert.match(
    publish.environment,
    /\(inputs.stage == 'recover' \|\| inputs.stage == 'rollback' \|\| inputs.stage == 'smoke-stopped' \|\| inputs.stage == 'history' \|\| inputs.stage == 'reconcile'\) && 'quorum-zip-recovery'/,
  );
  assert.equal(
    publish.steps.at(-1).env.QUORUM_DRAIN_BINDING,
    "${{ inputs.stage != 'worker' && inputs.stage != 'applications' && vars.QUORUM_DRAIN_BINDING || '' }}",
  );
  assert.equal(workflow.on.workflow_dispatch.inputs.drain_binding, undefined);
  assert.equal(
    publish.steps.at(-1).env.QUORUM_JOURNAL_RECONCILIATION,
    "${{ inputs.stage == 'reconcile' && vars.QUORUM_JOURNAL_RECONCILIATION || '' }}",
  );
});

test('download is pinned to the successful prepare attempt on the same repository, branch and revision', async () => {
  const data = {
    path: '.github/workflows/quorum-release.yml',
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
  assert.deepEqual(await check({}), { name: 'quorum-123-2', revision });
  const older = 'b'.repeat(40);
  await assert.rejects(check({ head_sha: older }, '123', 'applications'), /successful Quorum/);
  await assert.rejects(check({}, '123', 'start'), /Unknown/);
  for (const stage of [
    'recover',
    'rollback',
    'history',
    'reconcile',
    'readiness',
    'restore',
    'smoke-stopped',
    'smoke-isolation',
    'activate',
    'smoke-active',
    'deactivate',
  ]) {
    assert.deepEqual(await check({ head_sha: older }, '123', stage), {
      name: 'quorum-123-2',
      revision: older,
    });
    for (const change of [
      { head_sha: 'refs/heads/main' },
      { head_branch: 'fork' },
      { head_repository: { id: 999 } },
      { path: 'other.yml' },
      { conclusion: 'failure' },
      { run_attempt: 0 },
    ])
      await assert.rejects(check(change, '123', stage), /successful Quorum/);
  }
  for (const change of [
    { path: 'untrusted.yml' },
    { event: 'pull_request' },
    { event: 'push' },
    { conclusion: 'cancelled' },
    { head_repository: { id: 222 } },
    { head_branch: 'feature' },
    { head_sha: 'b'.repeat(40) },
    { run_attempt: 0 },
  ])
    await assert.rejects(check(change), /successful Quorum preparation/);
  await assert.rejects(check({}, '123/456'), /run ID/);
});

test('requests the Entra assertion lazily and reports only the verified release receipt', async () => {
  const env = {
    RUNNER_TEMP: '/runner-temp',
    QUORUM_CANDIDATE_REVISION: revision,
    QUORUM_APPROVED_SHA256: 'b'.repeat(64),
    QUORUM_RELEASE_BINDING: JSON.stringify({ prefix: 'aidlctest' }),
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
    assert.equal(options.approvedHash, env.QUORUM_APPROVED_SHA256);
    assert.equal(options.revision, revision);
    assert.equal(options.directory, '/runner-temp/quorum-candidate');
    assert.equal(options.stage, 'worker');
    assert.equal(await options.getAssertion(), 'fixture-assertion');
    return receipt;
  });
  assert.deepEqual(failures, []);
  assert.deepEqual(audiences, ['api://AzureADTokenExchange']);
  assert.deepEqual(summaries, [receipt]);
  const older = 'c'.repeat(40);
  const restore = { ...env, QUORUM_CANDIDATE_REVISION: older, QUORUM_RELEASE_FROM: 'd'.repeat(64) };
  for (const stage of ['recover', 'rollback', 'history', 'reconcile', 'readiness', 'restore']) {
    const historical = { ...context, payload: { ...context.payload, inputs: { stage } } };
    await publishFromActions(core, historical, restore, async (options) => {
      assert.equal(options.stage, stage);
      assert.equal(options.revision, older);
      assert.equal(options.env.QUORUM_RELEASE_FROM, restore.QUORUM_RELEASE_FROM);
      assert.equal(options.approvedHash, env.QUORUM_APPROVED_SHA256);
      return { stage, revision: older };
    });
  }
  assert.deepEqual(failures, []);
  const expected = [
    receipt,
    { stage: 'recover', revision: older },
    { stage: 'rollback', revision: older },
    { stage: 'history', revision: older },
    { stage: 'reconcile', revision: older },
    { stage: 'readiness', revision: older },
    { stage: 'restore', revision: older },
  ];
  assert.deepEqual(summaries, expected);
  let attempts = 0;
  const fail = async () => {
    attempts++;
    throw new Error('private provider message');
  };
  await publishFromActions(core, { ...context, ref: 'refs/heads/topic' }, env, fail);
  await publishFromActions(core, context, { ...env, QUORUM_APPROVED_SHA256: '' }, fail);
  await publishFromActions(core, context, restore, fail);
  await publishFromActions(core, context, env, fail);
  await publishFromActions(
    core,
    { ...context, payload: { ...context.payload, inputs: { stage: 'readiness' } } },
    restore,
    fail,
  );
  assert.match(failures.at(-1), /rollback readiness/);
  for (const stage of ['recover', 'rollback']) {
    await publishFromActions(
      core,
      { ...context, payload: { ...context.payload, inputs: { stage } } },
      restore,
      fail,
    );
    assert.match(failures.at(-1), /ZIP.*drain/);
  }
  await publishFromActions(
    core,
    { ...context, payload: { ...context.payload, inputs: { stage: 'reconcile' } } },
    restore,
    fail,
  );
  assert.match(failures.at(-1), /journal reconciliation.*Blob versions.*drain/);
  await publishFromActions(
    core,
    { ...context, payload: { ...context.payload, inputs: { stage: 'history' } } },
    restore,
    fail,
  );
  assert.match(failures.at(-1), /journal history.*versions.*drain/);
  assert.equal(attempts, 6);
  assert.equal(failures.length, 9);
  assert.doesNotMatch(failures.join(' '), /private provider message|fixture-assertion/);
  assert.deepEqual(summaries, expected);
});

test('managed stages route an approved older candidate to the lifecycle handler and redact provider errors', async () => {
  const failures = [],
    summaries = [];
  const core = {
    setFailed: (reason) => failures.push(reason),
    getIDToken: assert.fail,
    summary: {
      addHeading() {
        return this;
      },
      addCodeBlock(value) {
        summaries.push(JSON.parse(value));
        return this;
      },
      write() {},
    },
  };
  const env = {
    RUNNER_TEMP: '/runner',
    QUORUM_RELEASE_BINDING: '{}',
    QUORUM_APPROVED_SHA256: 'a'.repeat(64),
    QUORUM_CANDIDATE_REVISION: 'b'.repeat(40),
  };
  for (const stage of ['activate', 'deactivate']) {
    const event = { ...context, payload: { ...context.payload, inputs: { stage } } };
    const run = (action) => publishFromActions(core, event, env, assert.fail, action);
    await run(async (options) => {
      assert.equal(options.revision, env.QUORUM_CANDIDATE_REVISION);
      return { stage: options.stage };
    });
    await run(async () => {
      throw new Error('private provider details');
    });
  }
  assert.deepEqual(summaries, [{ stage: 'activate' }, { stage: 'deactivate' }]);
  assert.equal(failures.length, 2);
  for (const error of failures) {
    assert.match(error, /Quorum transition/);
    assert.doesNotMatch(error, /private provider/);
  }
});
