import { randomUUID } from 'node:crypto';
import { vi } from 'vitest';
import { artifactScope } from './artifact-fixture.js';

export async function intentFixture(
  platform,
  stages = [{ humanValidation: 'required' }, {}],
  meta = {},
) {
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
    ...(typeof meta === 'function' ? meta(placements) : meta),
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
