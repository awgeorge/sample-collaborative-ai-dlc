import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createDatabase } from '../postgres/database.js';
import { createPostgresPlatform } from '../postgres/index.js';
import { deliverWorkflowSignals } from '../workflow-signals.js';

let pool, platform;
beforeAll(async () => {
  pool = createDatabase({
    provider: 'local',
    connectionString: process.env.PLATFORM_TEST_DATABASE,
  });
  platform = await createPostgresPlatform({
    pool,
    provider: 'local',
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

async function fixture() {
  const executionId = randomUUID();
  const scope = {
    projectId: randomUUID(),
    intentId: executionId,
    executionId,
    orchestratorRunId: randomUUID(),
  };
  await platform.execution.createExecution({ ...scope, status: 'RUNNING' });
  const answer = async (unitSlug) => {
    const task = { ...scope, humanTaskId: randomUUID(), ...(unitSlug ? { unitSlug } : {}) };
    await platform.controllerActivities.openEngineGate({
      ...task,
      kind: 'approval',
      laneGate: Boolean(unitSlug),
    });
    await platform.execution.answerHumanTask({
      executionId,
      humanTaskId: task.humanTaskId,
      status: 'approved',
      answer: { decision: 'approve', note: 'Private review' },
      answeredBy: 'reviewer',
    });
    return task;
  };
  const deliver = (signal) =>
    deliverWorkflowSignals({ outbox: platform.outbox, executionId, workflow: { signal } });
  const expire = () =>
    pool.query(
      "UPDATE workflow_outbox SET lease_until=now()-interval '1 second' WHERE execution_id=$1 AND delivered_at IS NULL",
      [executionId],
    );
  return { executionId, answer, deliver, expire };
}

it('retries the same wake after consumption and an expired delivery lease', async () => {
  const { answer, deliver, expire, executionId } = await fixture();
  const task = await answer();
  const consumed = [];
  const signal = vi.fn(async () => {
    consumed.push(await platform.controllerActivities.resumeHumanTask(task));
    if (consumed.length === 1) await expire();
    return { accepted: true };
  });
  await expect(deliver(signal)).rejects.toMatchObject({ code: 'WORKFLOW_SIGNALS_PENDING' });
  const meta = await platform.execution.getExecution(executionId);
  expect(meta.status).toBe('RUNNING');
  expect(await deliver(signal)).toEqual({ delivered: 1 });
  expect(await deliver(signal)).toEqual({ delivered: 0 });
  expect(await platform.execution.getExecution(executionId)).toEqual(meta);
  expect(consumed[1]).toEqual(consumed[0]);
  expect(consumed[0].gate.answer.note).toBe('Private review');
  const message = {
    id: `answer:${executionId}:${task.humanTaskId}`,
    name: 'human-task-answered',
    executionId,
    runId: task.orchestratorRunId,
    payload: {
      humanTaskId: task.humanTaskId,
      runId: task.orchestratorRunId,
      stageInstanceId: null,
      stageCallbackId: null,
    },
  };
  expect(signal.mock.calls).toEqual([[message], [message]]);
});

it('retries only failed and unconfirmed deliveries and never retargets them to a replacement run', async () => {
  const { answer, deliver, expire, executionId } = await fixture();
  const a = await answer('a');
  const b = await answer('b');
  await answer('c');
  await expect(deliver()).rejects.toMatchObject({ code: 'WORKFLOW_UNAVAILABLE' });
  const first = vi.fn(async ({ payload }) => {
    if (payload.humanTaskId === a.humanTaskId) throw new Error('Lost connection');
    if (payload.humanTaskId === b.humanTaskId) return;
    return { accepted: true };
  });
  await expect(deliver(first)).rejects.toMatchObject({ code: 'WORKFLOW_SIGNALS_PENDING' });
  expect(first).toHaveBeenCalledTimes(3);
  expect(await deliver(first)).toEqual({ delivered: 0 });
  await platform.execution.updateExecution({ executionId, orchestratorRunId: 'replacement' });
  await expire();
  const retry = vi.fn(async () => ({ accepted: true }));
  const results = await Promise.all([deliver(retry), deliver(retry)]);
  expect(results.map((result) => result.delivered).toSorted()).toEqual([0, 2]);
  expect(retry.mock.calls.map(([message]) => message.payload.humanTaskId).toSorted()).toEqual(
    [a.humanTaskId, b.humanTaskId].toSorted(),
  );
  for (const [message] of retry.mock.calls) expect(message.runId).toBe(a.orchestratorRunId);
  await expect(platform.controllerActivities.resumeHumanTask(a)).rejects.toMatchObject({
    code: 'CONDITION_FAILED',
  });
});
