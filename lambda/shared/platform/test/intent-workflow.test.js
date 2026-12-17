import { randomUUID } from 'node:crypto';
import { beforeAll, afterAll, expect, it, vi } from 'vitest';
import { createDatabase } from '../postgres/database.js';
import { createPostgresPlatform } from '../postgres/index.js';
import { artifactScope } from './artifact-fixture.js';

let pool, platform;
beforeAll(async () => {
  pool = createDatabase({
    provider: 'local',
    connectionString: process.env.PLATFORM_TEST_DATABASE,
  });
  platform = await createPostgresPlatform({
    provider: 'local',
    pool,
    blobs: {},
    binding: {
      provider: 'local',
      adapterVersion: 1,
      schemaVersion: 1,
      workflowHost: 'contract-test',
      workflowVersion: randomUUID(),
      runtimeProfile: 'no-inference',
    },
  });
});
afterAll(async () => pool?.end());

async function fixture(stages = [{ humanValidation: 'required' }, {}], meta = {}) {
  const {
    execution,
    controllerActivities: activities,
    library: { repository },
  } = platform;
  const intent = activities.intentWorkflow;
  const scope = {
    ...(await artifactScope(platform)),
    orchestratorRunId: randomUUID(),
    route: randomUUID(),
  };
  const executionId = scope.intentId;
  const workflowId = randomUUID();
  const placements = [];
  const pins = { AGENT: {}, ARTIFACT: {}, RULE: {}, SENSOR: {}, KNOWLEDGE: {} };
  const block = async (type, id, content, version = 1) =>
    repository.putBlock({
      tenantId: 'default',
      type,
      blockId: id,
      version,
      content: { type, tenantId: 'default', id, version, ...content },
    });
  for (const stage of stages) {
    const stageId = randomUUID();
    const sensors = [];
    if (stage.sensor) {
      const id = randomUUID();
      await block('SENSOR', id, { severity: 'blocking', command: 'check.ts', fireOn: 'gate' });
      sensors.push(id);
      pins.SENSOR[id] = { tenantId: 'default', version: 1 };
    }
    await block('STAGE', stageId, { phase: 'inception', mode: 'inline', sensors, ...stage });
    placements.push({
      stageId,
      stageTenant: 'default',
      pinnedVersion: 1,
      order: placements.length,
      scopeMembership: { feature: 'EXECUTE' },
    });
  }
  await repository.putWorkflowVersion({
    tenantId: 'default',
    workflowId,
    workflowVersion: 1,
    content: {
      workflowId,
      workflowVersion: 1,
      placements,
      phases: [],
      ruleRefs: [],
      scopeRefs: [],
    },
  });
  await execution.createExecution({
    executionId,
    projectId: scope.projectId,
    intentId: executionId,
    orchestratorRunId: scope.orchestratorRunId,
    workflowId,
    workflowVersion: 1,
    scope: 'feature',
    methodologyPins: pins,
    ...meta,
  });
  const dispatch = vi.fn(async () => ({ accepted: true }));
  const step = () => intent.step(scope, { activities, dispatch });
  const start = async () => {
    await intent.schedule(scope);
    await step();
    await step();
  };
  const call = () => dispatch.mock.calls.at(-1)[0];
  const worker = () => ({
    executionId,
    stageInstanceId: call().stage.stageInstanceId,
    ownership: call().ownership,
  });
  const result = (state = 'SUCCEEDED') => ({
    state,
    stageInstanceId: call().stage.stageInstanceId,
    stageCallbackId: call().ownership.stageCallbackId,
  });
  const complete = async (state = 'SUCCEEDED') => {
    await execution.updateStageState({ ...worker(), state });
    return intent.completeStage(scope, result(state));
  };
  const read = () => execution.getExecution(executionId);
  const answer = async (decision) =>
    execution.answerHumanTask({
      executionId,
      humanTaskId: (await read()).pendingHumanTaskId,
      status: 'answered',
      answer: { decision },
      answeredBy: 'reviewer',
    });
  return {
    intent,
    activities,
    scope,
    executionId,
    execution,
    placements,
    block,
    dispatch,
    step,
    start,
    worker,
    call,
    result,
    complete,
    read,
    answer,
  };
}

it('schedules a pinned plan once, waits for confirmed work and advances only after the saved approval', async () => {
  const f = await fixture();
  expect(f.execution.intentWorkflow).toBeUndefined();
  await Promise.all([f.intent.schedule(f.scope), f.intent.schedule(f.scope)]);
  await f.block('STAGE', f.placements[0].stageId, { humanValidation: 'none' }, 2);
  await f.start();
  expect(f.call().stage).toMatchObject({ stageVersion: 1, stageId: f.placements[0].stageId });
  await f.execution.updateStageState({ ...f.worker(), state: 'SUCCEEDED' });
  expect(await f.step()).toEqual({ state: 'WAITING' });
  expect((await f.read()).pendingHumanTaskId).toBeNull();
  await f.complete();
  const prior = f.result();
  await expect(
    f.execution.updateStageState({ ...f.worker(), state: 'FAILED' }),
  ).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
  await Promise.all([f.step(), f.step()]);
  expect((await f.read()).status).toBe('WAITING');
  expect(f.dispatch).toHaveBeenCalledOnce();
  expect(await f.answer('approve')).toBeTruthy();
  await f.step();
  await f.step();
  expect(f.call().stage.stageId).toBe(f.placements[1].stageId);
  expect(await f.intent.completeStage(f.scope, prior)).toEqual({ accepted: true });
  await f.complete();
  expect(await f.step()).toEqual({ state: 'SUCCEEDED' });
  expect(await f.step()).toEqual({ state: 'SUCCEEDED' });
  expect((await f.read()).status).toBe('SUCCEEDED');
  const records = await f.execution.getExecutionRecords(f.executionId);
  expect(records.receipts.map((r) => r.kind)).toEqual(['stage-approval']);
  expect(records.humanTasks).toHaveLength(1);
  expect(records.events.map((e) => e.eventType).toSorted()).toEqual([
    'v2.execution.succeeded',
    'v2.stage.validated',
  ]);
  const messages = await platform.outbox.claim({ executionId: f.executionId });
  expect(messages.map((m) => m.name).toSorted()).toEqual([
    'human-task-answered',
    'intent-stage-completed',
    'intent-stage-completed',
    'intent-start',
  ]);
});

it('resumes a parked conversation with a new callback and rejects late writes', async () => {
  const f = await fixture([{}]);
  await f.start();
  const previous = f.worker();
  await f.execution.updateStageState({ ...previous, state: 'RUNNING', cliSessionId: 'saved' });
  const task = await f.execution.createHumanTask({
    ...previous,
    kind: 'question',
    prompt: 'Which branch?',
  });
  await f.answer('main');
  await f.intent.completeStage(f.scope, f.result('WAITING_FOR_HUMAN'));
  await f.step();
  await f.step();
  expect(f.call().resumeHumanTaskId).toBe(task.humanTaskId);
  expect(f.call().ownership.stageCallbackId).not.toBe(previous.ownership.stageCallbackId);
  await expect(f.execution.resumeStageRow(previous)).rejects.toMatchObject({
    code: 'CONDITION_FAILED',
  });
  expect(await f.execution.resumeStageRow(f.worker())).toMatchObject({
    cliSessionId: 'saved',
    pendingHumanTaskId: null,
  });
  await f.complete();
  expect(await f.step()).toEqual({ state: 'SUCCEEDED' });
});

it('sends requested changes back to the same attempt before permitting approval', async () => {
  const f = await fixture([{ humanValidation: 'required' }]);
  await f.start();
  await f.complete();
  await f.step();
  const review = await f.answer('request-changes');
  await f.step();
  await f.step();
  expect(f.call()).toMatchObject({ validationRound: 1, resumeHumanTaskId: review.humanTaskId });
  expect(await f.execution.listReceipts(f.executionId)).toEqual([]);
  await expect(f.intent.completeStage(f.scope, f.result())).rejects.toMatchObject({
    code: 'CONDITION_FAILED',
  });
  await f.execution.resumeStageRow(f.worker());
  await f.complete();
  await f.step();
  expect((await f.read()).pendingHumanTaskId).not.toBe(review.humanTaskId);
  await f.answer('approve');
  expect(await f.step()).toEqual({ state: 'SUCCEEDED' });
});

it('reuses the dispatch key after an unknown outcome, rejects forged completion and stops on failure', async () => {
  const f = await fixture();
  f.dispatch.mockRejectedValueOnce(new Error('unknown outcome'));
  await expect(f.start()).rejects.toThrow('unknown outcome');
  await f.step();
  await f.step();
  expect(f.dispatch).toHaveBeenCalledTimes(2);
  expect(f.dispatch.mock.calls[0]).toEqual(f.dispatch.mock.calls[1]);
  await expect(f.intent.completeStage(f.scope, f.result())).rejects.toMatchObject({
    code: 'CONDITION_FAILED',
  });
  await f.complete('FAILED');
  await expect(f.intent.completeStage(f.scope, f.result())).rejects.toMatchObject({
    code: 'CONDITION_FAILED',
  });
  expect(await f.step()).toEqual({ state: 'FAILED' });
  expect((await f.read()).status).toBe('FAILED');
});

it('stops a stale run and cannot switch project, route or platform', async () => {
  const f = await fixture();
  await f.start();
  for (const changed of [
    { projectId: 'other' },
    { route: 'other' },
    { orchestratorRunId: 'other' },
  ])
    await expect(f.intent.schedule({ ...f.scope, ...changed })).rejects.toMatchObject({
      code: 'CONDITION_FAILED',
    });
  const other = await createPostgresPlatform({
    provider: 'local',
    pool,
    binding: { ...platform.binding, runtimeProfile: 'different' },
  });
  await expect(other.controllerActivities.intentWorkflow.status(f.scope)).rejects.toMatchObject({
    code: 'EXECUTION_PLATFORM_MISMATCH',
  });
  await f.execution.updateExecution({
    executionId: f.executionId,
    orchestratorRunId: 'replacement',
  });
  expect(await f.step()).toEqual({ state: 'SUPERSEDED' });
  await expect(f.intent.completeStage(f.scope, f.result())).rejects.toMatchObject({
    code: 'CONDITION_FAILED',
  });
  expect((await f.read()).orchestratorRunId).toBe('replacement');
});

it('refuses a blocking write sensor on a stage without human validation', async () => {
  const f = await fixture([{ sensor: true }]);
  await f.start();
  await f.execution.recordSensorRun({
    ...f.worker(),
    sensorId: f.call().stage.sensors[0].sensorId,
    severity: 'blocking',
    kind: 'script',
    plane: 'write',
    result: 'FAIL',
  });
  await f.complete();
  expect(await f.step()).toEqual({ state: 'FAILED' });
});

it.each([
  { engine: 'native' },
  { methodologyPins: null },
  { scope: 'unknown' },
  { status: 'DRAFT' },
])('does not start unsupported or unconfigured work %j', async (meta) => {
  const f = await fixture([{}], meta);
  await expect(f.intent.schedule(f.scope)).rejects.toThrow();
  expect(await platform.outbox.claim({ executionId: f.executionId })).toEqual([]);
});

it('cannot advance or issue a validation gate without the pinned sensor evidence', async () => {
  const f = await fixture([{ sensor: true, humanValidation: 'required' }]);
  await f.start();
  await f.complete();
  await expect(f.step()).rejects.toThrow('Missing sensor evidence');
  expect((await f.read()).pendingHumanTaskId).toBeNull();
  expect(f.dispatch).toHaveBeenCalledOnce();
});

it('refuses fan-out plans before creating an outbox message', async () => {
  const f = await fixture([{ produces: ['unit-of-work-dependency'] }, { forEach: 'unit-of-work' }]);
  await expect(f.intent.schedule(f.scope)).rejects.toMatchObject({
    code: 'UNSUPPORTED_INTENT_PLAN',
  });
  expect(await platform.outbox.claim({ executionId: f.executionId })).toEqual([]);
});

it('does not repeat a consumed approval after a lost receipt acknowledgement', async () => {
  const f = await fixture([{ humanValidation: 'required' }]);
  await f.start();
  await f.complete();
  await f.step();
  await f.answer('approve');
  const activities = {
    ...f.activities,
    recordStageApproval: async (input) => {
      await f.activities.recordStageApproval(input);
      throw new Error('lost reply');
    },
  };
  await expect(f.intent.step(f.scope, { activities, dispatch: f.dispatch })).rejects.toThrow(
    'lost reply',
  );
  expect(await f.step()).toEqual({ state: 'SUCCEEDED' });
  expect(await f.execution.listReceipts(f.executionId)).toHaveLength(1);
});
