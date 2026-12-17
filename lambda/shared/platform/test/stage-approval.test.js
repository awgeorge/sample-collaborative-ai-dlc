import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createDatabase } from '../postgres/database.js';
import { createPostgresPlatform } from '../postgres/index.js';

let pool, platform;
beforeAll(async () => {
  pool = createDatabase({
    provider: 'local',
    connectionString: process.env.PLATFORM_TEST_DATABASE,
  });
  platform = await createPostgresPlatform({
    provider: 'local',
    pool,
    binding: {
      provider: 'local',
      adapterVersion: 1,
      schemaVersion: 1,
      workflowHost: 'contract-test',
      workflowVersion: '1',
      runtimeProfile: 'no-inference',
    },
  });
});
afterAll(async () => pool?.end());

const check = { sensorId: 'lint', severity: 'blocking', fireOn: 'gate' };
async function fixture() {
  const scope = { projectId: randomUUID(), intentId: randomUUID() };
  const executionId = scope.intentId;
  const ownership = {
    orchestratorRunId: 'run-1',
    stageInstanceId: 'design-1',
    stageCallbackId: randomUUID(),
  };
  const { stageInstanceId, orchestratorRunId, stageCallbackId } = ownership;
  const task = {
    ...scope,
    executionId,
    stageInstanceId,
    orchestratorRunId,
    humanTaskId: randomUUID(),
  };
  const input = { ...task, attempt: 1 };
  await platform.knowledge.createProject({ projectId: scope.projectId, name: 'Review' });
  await platform.knowledge.ensureIntent({ ...scope, title: 'Release gate' });
  await platform.execution.createExecution({
    ...scope,
    executionId,
    orchestratorRunId,
    status: 'RUNNING',
  });
  await platform.execution.putStage({
    executionId,
    stageInstanceId,
    stageId: 'design',
    state: 'PENDING',
    attempt: 1,
  });
  await platform.execution.claimStageAttempt({ executionId, ownership });
  await platform.execution.updateStageState({
    executionId,
    stageInstanceId,
    ownership,
    state: 'SUCCEEDED',
  });
  const sensor = (fields = {}) =>
    platform.execution.recordSensorRun({
      executionId,
      stageInstanceId,
      ownership,
      sensorId: 'lint',
      kind: 'script',
      severity: 'blocking',
      plane: 'gate',
      result: 'FAIL',
      detail: { reason: 'Check imports' },
      ...fields,
    });
  const open = (evidence = {}, fields = {}) =>
    platform.controllerActivities.openEngineGate({
      ...input,
      kind: 'validation',
      learningsRitual: true,
      validation: {
        stageCallbackId,
        policy: {},
        outputArtifacts: [],
        sensors: [check],
        ...evidence,
      },
      ...fields,
    });
  const gate = () => platform.execution.getHumanTask(executionId, task.humanTaskId);
  const answer = (decision, fields = {}) =>
    platform.execution.answerHumanTask({
      executionId,
      humanTaskId: task.humanTaskId,
      status: 'answered',
      answeredBy: 'reviewer',
      answeredByName: 'Ada',
      answer: decision,
      ...fields,
    });
  const resume = () => platform.controllerActivities.resumeHumanTask(task);
  return { scope, input, ownership, sensor, open, gate, answer, resume };
}

it.each([
  ['clear', { result: 'PASS' }, ['approve', 'request-changes']],
  ['inconclusive', { result: 'INCONCLUSIVE' }, ['request-changes', 'override-and-approve']],
  ['blocked', { result: 'BLOCKED' }, ['request-changes', 'override-and-approve']],
  [
    'irrelevant',
    { result: 'INCONCLUSIVE', applicability: 'NOT_APPLICABLE', detail: { notApplicable: true } },
    ['approve', 'request-changes'],
  ],
  [
    'unknown',
    { result: 'INCONCLUSIVE', applicability: 'UNKNOWN', detail: { notApplicable: true } },
    ['request-changes', 'override-and-approve'],
  ],
])('derives options from the current %s gate check', async (_, verdict, options) => {
  const f = await fixture();
  await f.sensor(verdict);
  await f.open();
  expect((await f.gate()).options).toEqual(options);
  expect(await f.open()).toEqual({ humanTaskId: f.input.humanTaskId });
  await expect(f.open({ policy: { planApproval: 'required' } })).rejects.toMatchObject({
    code: 'CONDITION_FAILED',
  });
});

it('applies pinned severity and refuses plain approval or a blank override before queuing a signal', async () => {
  const f = await fixture();
  await f.sensor({ severity: 'advisory' });
  await f.open();
  const gate = await f.gate();
  expect(gate.options).toEqual(['request-changes', 'override-and-approve']);
  expect(gate.findings).toMatchObject([
    { code: 'sensor_gate_blocking', detail: { sensorId: 'lint', reason: 'Check imports' } },
  ]);
  expect(JSON.stringify(gate)).not.toContain(f.ownership.stageCallbackId);
  for (const answer of [
    'approve',
    'grant-autonomy',
    'unknown',
    { decision: 'override-and-approve', reason: '  ' },
  ])
    expect(await f.answer(answer)).toBeNull();
  expect(await f.answer('approve', { status: 'approved' })).toBeNull();
  expect(await f.gate()).toEqual(gate);
  expect(await platform.outbox.claim({ executionId: f.input.executionId })).toEqual([]);
  expect(await f.answer('request-changes')).toMatchObject({ status: 'answered' });
});

it('withholds all approvals on a release integrity failure even alongside an overridable sensor', async () => {
  const f = await fixture();
  await f.sensor();
  const other = { sensorId: 'manifest', severity: 'advisory' };
  await f.sensor({
    ...other,
    result: 'INCONCLUSIVE',
    detail: { releaseIntegrityFailure: true, notApplicable: true },
  });
  await f.open({ sensors: [check, { ...other, fireOn: 'gate' }] });
  expect((await f.gate()).options).toEqual(['request-changes']);
  expect(await f.answer({ decision: 'override-and-approve', reason: 'Bypass' })).toBeNull();
});

it('rejects stale approvals after a late sensor result, but still allows a revision', async () => {
  const f = await fixture();
  await f.sensor({ result: 'PASS' });
  await f.open();
  await f.sensor();
  expect(await f.answer('approve')).toBeNull();
  expect(await platform.outbox.claim({ executionId: f.input.executionId })).toEqual([]);
  expect(await f.answer('request-changes')).toMatchObject({ status: 'answered' });
});

it('refuses missing, held write and replaced callback evidence', async () => {
  const f = await fixture();
  await expect(f.open()).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
  await f.sensor({ plane: 'write', held: true });
  await expect(f.open({ sensors: [{ ...check, fireOn: 'write' }] })).rejects.toMatchObject({
    code: 'CONDITION_FAILED',
  });
  await expect(f.open()).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
  const replacement = { ...f.ownership, stageCallbackId: randomUUID() };
  await platform.execution.claimStageAttempt({
    executionId: f.input.executionId,
    ownership: replacement,
  });
  await expect(f.open({ sensors: [] })).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
  await expect(f.open({ stageCallbackId: replacement.stageCallbackId })).rejects.toMatchObject({
    code: 'CONDITION_FAILED',
  });
  expect(await f.gate()).toBeNull();
});

it('uses the saved checkpoint receipts and actual artifact heads alongside advisory sensors', async () => {
  const f = await fixture();
  await f.sensor({ severity: 'advisory' });
  await platform.execution.putReceipt({
    executionId: f.input.executionId,
    stageInstanceId: f.input.stageInstanceId,
    attempt: 1,
    kind: 'plan-approval',
    choice: 'approve',
  });
  await f.open({
    sensors: [{ ...check, severity: 'advisory' }],
    policy: { planApproval: 'required' },
    outputArtifacts: [{ artifact: 'design' }],
  });
  const gate = await f.gate();
  expect(gate.findings.map((item) => item.code)).toEqual([
    'required_artifact_missing',
    'sensor_gate_advisory',
  ]);
  expect(gate.options).toEqual(['request-changes', 'override-and-approve']);
});
