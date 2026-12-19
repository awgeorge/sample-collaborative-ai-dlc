import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import yaml from 'js-yaml';

const dir = new URL('../../.github/workflows/', import.meta.url);
const workflows = readdirSync(dir)
  .filter((name) => /\.ya?ml$/.test(name))
  .map((name) => ({ name, doc: yaml.load(readFileSync(new URL(name, dir), 'utf8')) }));

test('every job that runs on a runner has a timeout', () => {
  const missing = workflows.flatMap(({ name, doc }) =>
    Object.entries(doc.jobs)
      .filter(([, job]) => job['runs-on'] && typeof job['timeout-minutes'] !== 'number')
      .map(([id]) => `${name}:${id}`),
  );
  assert.deepEqual(missing, [], 'without timeout-minutes a hung job holds a runner for 6 hours');
});

// CodeBuild starts a runner only for a job whose sender has write access to
// this repository (docs/development/ci-runners.md). A job that asks for the
// runner without such a sender waits until GitHub ends it, so each job asks
// for it only in this repository, for a run a person started, and not for a
// pull request from a fork or opened by a bot.
const OWN_RUN =
  "${{ github.repository == 'aws-samples/sample-collaborative-ai-dlc' && " +
  "!endsWith(github.actor, '[bot]') && " +
  '(!github.event.pull_request || ' +
  '(github.event.pull_request.head.repo.id == github.event.repository.id && ' +
  "github.event.pull_request.user.type != 'Bot')) && format('codebuild-collaborative-github-";

const asksForCodeBuild = (job) =>
  JSON.stringify([job['runs-on'], job.strategy?.matrix]).includes('codebuild-');

test('only runs that this repository started get the CodeBuild runner', () => {
  const unguarded = workflows.flatMap(({ name, doc }) =>
    Object.entries(doc.jobs)
      .filter(([, job]) => asksForCodeBuild(job) && !String(job['runs-on']).startsWith(OWN_RUN))
      .map(([id]) => `${name}:${id}`),
  );
  assert.deepEqual(unguarded, [], 'the job would wait for a runner that CodeBuild does not start');
});

const triggers = (doc) =>
  typeof doc.on === 'string' ? [doc.on] : Array.isArray(doc.on) ? doc.on : Object.keys(doc.on);

// Any account can open an issue or comment on one. Its jobs get no CodeBuild
// runner, whatever the expression says.
test('workflows that any account can start use GitHub-hosted runners', () => {
  const waiting = workflows
    .filter(({ doc }) => triggers(doc).some((event) => /^(issues|issue_comment)$/.test(event)))
    .flatMap(({ name, doc }) =>
      Object.entries(doc.jobs)
        .filter(([, job]) => asksForCodeBuild(job))
        .map(([id]) => `${name}:${id}`),
    );
  assert.deepEqual(waiting, [], 'the job would wait for a runner that CodeBuild does not start');
});

// A concurrency group keeps one pending run: a later run in the same group
// replaces it even without cancel-in-progress. Runs outside pull requests
// therefore get a group of their own (the run id).
const PER_RUN_OUTSIDE_PRS = "github.event_name == 'pull_request' && github.ref || github.run_id";

test('runs on pushes and schedules are never cancelled by a later run', () => {
  const cancelling = workflows
    .filter(({ doc }) => triggers(doc).some((event) => event === 'push' || event === 'schedule'))
    .flatMap(({ name, doc }) =>
      [
        ['workflow', doc.concurrency],
        ...Object.entries(doc.jobs).map(([id, job]) => [id, job.concurrency]),
      ]
        .filter(
          ([, concurrency]) =>
            concurrency?.['cancel-in-progress'] === true &&
            !String(concurrency.group).includes(PER_RUN_OUTSIDE_PRS),
        )
        .map(([where]) => `${name}:${where}`),
    );
  assert.deepEqual(
    cancelling,
    [],
    'quick merges to main would leave earlier commits with cancelled checks',
  );
});

// A step with its own wait (actions/deploy-pages `timeout`, in milliseconds)
// must finish inside the job: a job timeout cancels the step mid-flight.
test('job timeouts leave room for the waits their steps configure', () => {
  const cut = workflows.flatMap(({ name, doc }) =>
    Object.entries(doc.jobs).flatMap(([id, job]) =>
      (job.steps ?? [])
        .filter((step) => Number(step.with?.timeout) >= job['timeout-minutes'] * 60_000)
        .map((step) => `${name}:${id}:${step.id ?? step.uses}`),
    ),
  );
  assert.deepEqual(cut, [], 'the job timeout would cancel the step before its own wait ends');
});

test('Azure PR validation runs both isolated suites without cloud access', () => {
  const { doc } = workflows.find(({ name }) => name === 'azure-validation.yml');
  assert.ok(Object.hasOwn(doc.on, 'pull_request'));
  assert.deepEqual(doc.permissions, { contents: 'read' });
  assert.ok(doc.jobs.platform.steps.some((step) => step.run === 'npm run intent:npm -- verify'));
  for (const [job, command] of [
    [doc.jobs.platform, 'npm run test:platform'],
    [doc.jobs.infrastructure, 'npm run test:azure-infra -- --build-dashboard'],
  ]) {
    assert.equal(job.permissions, undefined);
    assert.equal(job.environment, undefined);
    assert.equal(job['runs-on'], 'ubuntu-latest');
    assert.ok(job.steps.some((step) => step.run === command));
    assert.doesNotMatch(JSON.stringify(job), /secrets\.|azure\/login|terraform apply/i);
  }
});
