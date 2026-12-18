import { app } from '@azure/functions';
import { DummyOrchestrationContext } from 'durable-functions';
import { afterEach, expect, it, vi } from 'vitest';
import {
  createIntentClient,
  intentInstanceId,
  intentRoute,
} from '../../../azure-api/intent-client.js';
import { registerIntentOrchestration } from '../../../azure-api/intent-orchestrator.js';
import { intentSignalId } from '../intent-workflow.js';

afterEach(() => vi.restoreAllMocks());
const taskHub = { name: 'IntentHub', account: 'intenttest' };
const scope = {
  projectId: 'p',
  intentId: 'i',
  orchestratorRunId: 'r',
  route: intentRoute(taskHub),
};
const instanceId = intentInstanceId(scope);
const start = new Date('2026-01-01T00:00:00Z');
const completed = (TaskScheduledId, state) => ({
  EventType: 5,
  TaskScheduledId,
  Result: JSON.stringify({ state }),
});
const wake = {
  EventType: 15,
  Name: 'intent-changed-v1',
  Input: JSON.stringify({ state: 'SUCCEEDED', answer: 'untrusted' }),
};

function register() {
  const functions = {};
  vi.spyOn(app, 'generic').mockImplementation((name, { handler }) => {
    functions[name] = handler;
  });
  const step = vi.fn();
  const activities = { intentWorkflow: { step } };
  const dispatch = vi.fn();
  registerIntentOrchestration({ activities, dispatch, route: scope.route });
  const replay = (events, id = instanceId) =>
    functions['intent-run-v1'](
      {
        instanceId: id,
        input: scope,
        isReplaying: true,
        upperSchemaVersion: 3,
        maximumShortTimerDuration: '6.00:00:00',
        longRunningTimerIntervalDuration: '3.00:00:00',
        history: [{ EventType: 12 }, { EventType: 0 }, ...events].map((event) => ({
          Timestamp: start,
          IsPlayed: true,
          ...event,
        })),
      },
      new DummyOrchestrationContext(),
    );
  return { step, activities, dispatch, replay, run: functions['intent-step-v1'] };
}

it('replays duplicate early wakes without trusting their payload or calling the dispatcher', async () => {
  const { replay, step, dispatch } = register();
  const history = [
    completed(0, 'RUNNING'),
    wake,
    completed(1, 'WAITING'),
    wake,
    completed(3, 'WAITING'),
    completed(5, 'FAILED'),
  ];
  const result = await replay(history);
  expect(await replay(history)).toEqual(result);
  expect(result).toMatchObject({ isDone: true, output: { state: 'FAILED' } });
  const actions = result.actions.flat();
  expect(actions.filter((a) => a.functionName).map((a) => a.input)).toEqual([
    scope,
    scope,
    scope,
    scope,
  ]);
  const races = actions.filter((a) => a.compoundActions);
  expect(races).toHaveLength(2);
  for (const race of races)
    expect(race.compoundActions).toMatchObject([
      { externalEventName: 'intent-changed-v1' },
      { isCanceled: true, fireAt: new Date(start.getTime() + 300000) },
    ]);
  expect(JSON.stringify(result)).not.toContain('untrusted');
  expect(step).not.toHaveBeenCalled();
  expect(dispatch).not.toHaveBeenCalled();
  await expect(replay([], 'wrong')).rejects.toThrow('Invalid intent instance');
});

it('reconciles missed events on the durable clock and bounds history across busy runs', async () => {
  const { replay } = register();
  const clock = new Date(start.getTime() + 42000);
  const waiting = [{ EventType: 12, Timestamp: clock }, completed(0, 'WAITING')];
  const pending = await replay(waiting);
  expect(pending.actions.flat().at(-1).compoundActions[1].fireAt).toEqual(
    new Date(clock.getTime() + 300000),
  );
  for (const events of [
    [...waiting, { EventType: 11, TimerId: 1 }],
    Array.from({ length: 32 }, (_, i) => completed(i, 'RUNNING')),
  ]) {
    const result = await replay(events);
    expect(result.actions.flat().at(-1)).toMatchObject({ input: scope, actionType: 4 });
  }
});

it('routes only matching activity calls and sanitizes both errors and outcomes', async () => {
  const { step, activities, dispatch, run } = register();
  step.mockResolvedValue({ state: 'WAITING', prompt: 'private' });
  expect(await run(scope)).toEqual({ state: 'WAITING' });
  expect(step).toHaveBeenCalledWith(scope, { activities, dispatch });
  for (const change of [{ route: 'another' }, { prompt: 'private' }])
    await expect(run({ ...scope, ...change })).rejects.toThrow(/^Intent workflow step failed$/);
  expect(step).toHaveBeenCalledOnce();
  step.mockRejectedValueOnce({ code: 'quorum_edit_active' });
  expect(await run(scope)).toEqual({ state: 'WAITING' });
  step.mockRejectedValue(new Error('private data'));
  await expect(run(scope)).rejects.toThrow(/^Intent workflow step failed$/);
});

const request = {
  name: 'intent-start',
  executionId: 'i',
  runId: 'r',
  payload: { projectId: 'p', runId: 'r' },
  id: intentSignalId(scope, 'intent-start'),
};
const answer = {
  ...request,
  name: 'human-task-answered',
  id: 'answer:i:t',
  payload: { ...request.payload, humanTaskId: 't', stageCallbackId: 'private' },
};
const running = { name: 'intent-run-v1', instanceId, input: scope, runtimeStatus: 'Running' };

function listener() {
  const client = {
    taskHubName: taskHub.name,
    getStatus: vi.fn().mockResolvedValue(null),
    startNew: vi.fn().mockResolvedValue(instanceId),
    raiseEvent: vi.fn(),
  };
  const intent = { status: vi.fn().mockResolvedValue({ state: 'RUNNING' }) };
  const { signal } = createIntentClient({ client, taskHub, intent });
  return { client, intent, signal };
}

it('reconciles a lost start response and sends only an opaque wake to the original run', async () => {
  const { client, intent, signal } = listener();
  expect(await signal(answer)).toEqual({ accepted: false });
  client.startNew.mockRejectedValueOnce(new Error('lost'));
  await expect(signal(request)).rejects.toThrow('lost');
  expect(client.startNew).toHaveBeenCalledWith('intent-run-v1', { instanceId, input: scope });
  client.getStatus.mockResolvedValue(running);
  expect(await signal(request)).toEqual({ accepted: true });
  expect(client.startNew).toHaveBeenCalledOnce();
  expect(await signal(answer)).toEqual({ accepted: true });
  expect(client.raiseEvent).toHaveBeenCalledWith(instanceId, 'intent-changed-v1', {
    id: expect.stringMatching(/^[a-f0-9]{64}$/),
  });
  expect(intent.status).toHaveBeenCalledWith(scope);
  client.getStatus
    .mockResolvedValueOnce(running)
    .mockResolvedValue({ ...running, runtimeStatus: 'Failed' });
  expect(await signal(answer)).toEqual({ accepted: false });
  intent.status.mockResolvedValue({ state: 'SUPERSEDED' });
  expect(await signal(answer)).toEqual({ accepted: true });
  expect(client.raiseEvent).toHaveBeenCalledTimes(2);
});

it('does not start on other signals or address a different hub, instance or scope', async () => {
  const { client, intent, signal } = listener();
  for (const changes of [{ name: 'quorum-edit-requested' }, { id: 'other' }, { runId: 'other' }])
    expect(await signal({ ...request, ...changes })).toEqual({ accepted: false });
  for (const changes of [
    { instanceId: 'other' },
    { name: 'other' },
    { input: { ...scope, projectId: 'other' } },
    { runtimeStatus: 'Pending' },
  ]) {
    client.getStatus.mockResolvedValue({ ...running, ...changes });
    expect(await signal(answer)).toEqual({ accepted: false });
  }
  expect(
    createIntentClient({ client, intent, taskHub: { ...taskHub, name: 'Wrong' } }),
  ).toBeUndefined();
  expect(client.startNew).not.toHaveBeenCalled();
  expect(client.raiseEvent).not.toHaveBeenCalled();
});

const recovery = { ...request, payload: { ...request.payload, recover: true } };
it.each(['Failed', 'Terminated', null])(
  'recovers only the bound interrupted instance (%s)',
  async (status) => {
    const { client, signal } = listener();
    client.getStatus.mockResolvedValue(status && { ...running, runtimeStatus: status });
    if (status) expect(await signal(request)).toEqual({ accepted: false });
    expect(await signal(recovery)).toEqual({ accepted: true });
    expect(client.startNew).toHaveBeenCalledWith('intent-run-v1', { instanceId, input: scope });
    client.getStatus.mockResolvedValue(running);
    expect(await signal(recovery)).toEqual({ accepted: true });
    expect(client.startNew).toHaveBeenCalledOnce();
    expect(client.raiseEvent).toHaveBeenCalledOnce();
  },
);

it('never replaces a mismatched or completed instance, or races a retired run', async () => {
  const { client, intent, signal } = listener();
  for (const status of [
    { ...running, runtimeStatus: 'Failed', input: { ...scope, route: 'different' } },
    { ...running, runtimeStatus: 'Completed' },
    { ...running, runtimeStatus: 'Suspended' },
  ]) {
    client.getStatus.mockResolvedValue(status);
    expect(await signal(recovery)).toEqual({ accepted: false });
  }
  client.getStatus.mockResolvedValue({ ...running, runtimeStatus: 'Failed' });
  intent.status
    .mockResolvedValueOnce({ state: 'RUNNING' })
    .mockResolvedValue({ state: 'SUPERSEDED' });
  expect(await signal(recovery)).toEqual({ accepted: true });
  expect(client.startNew).not.toHaveBeenCalled();
  expect(client.raiseEvent).not.toHaveBeenCalled();
});
