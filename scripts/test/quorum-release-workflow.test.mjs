import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import yaml from 'js-yaml';
import { candidateArtifact, publishFromActions } from '../quorum-release-workflow.mjs';
import { revision } from './helpers/quorum-release.mjs';

const context = {
  repo: { owner: 'example', repo: 'project' },
  payload: { repository: { id: 111, default_branch: 'main' } },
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
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  const { prepare, publish } = workflow.jobs;
  assert.equal(prepare.permissions, undefined);
  assert.equal(prepare.environment, undefined);
  assert.deepEqual(publish.permissions, { contents: 'read', actions: 'read', 'id-token': 'write' });
  assert.ok(publish['runs-on'].includes('quorum-release'));
  assert.equal(publish.concurrency['cancel-in-progress'], false);
  assert.match(publish.if, /QUORUM_RELEASES_ENABLED == 'true'/);
  assert.match(publish.environment, /quorum-worker.*quorum-applications/);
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
  assert.equal(publish.steps.at(-2).with.name, '${{ steps.candidate.outputs.name }}');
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
  const check = (changes, runId = '123') =>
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
      context,
      runId,
    );
  assert.equal(await check({}), 'quorum-123-2');
  for (const change of [
    { path: 'untrusted.yml' },
    { event: 'pull_request' },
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
    RELEASE_STAGE: 'worker',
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
  let attempts = 0;
  const fail = async () => {
    attempts++;
    throw new Error('private provider message');
  };
  await publishFromActions(core, { ...context, ref: 'refs/heads/topic' }, env, fail);
  await publishFromActions(core, context, { ...env, QUORUM_APPROVED_SHA256: '' }, fail);
  await publishFromActions(core, context, env, fail);
  assert.equal(attempts, 1);
  assert.equal(failures.length, 3);
  assert.doesNotMatch(failures.join(' '), /private provider message|fixture-assertion/);
  assert.deepEqual(summaries, [receipt]);
});
