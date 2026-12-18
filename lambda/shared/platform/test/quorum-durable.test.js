import { app } from '@azure/functions';
import { DummyOrchestrationContext } from 'durable-functions';
import { afterEach, expect, it, vi } from 'vitest';
import { quorumInstanceId } from '../../../azure-api/quorum-client.js';
import { registerQuorumOrchestration } from '../../../azure-api/quorum-orchestrator.js';

afterEach(() => vi.restoreAllMocks());

const scope = { projectId: 'p', intentId: 'i', editId: 'e', runId: 'r' };
const start = new Date('2026-01-01T00:00:00Z');
const planning = { state: 'PLANNING', deadlineAt: '2026-01-01T01:00:00.000Z' };
const review = { state: 'AWAITING_APPROVAL', deadlineAt: '2026-01-04T00:01:00.000Z' };
const applying = { state: 'APPLYING', deadlineAt: '2026-01-01T04:02:00.000Z' };

// Drive the SDK's registered handler with Durable Task history. Activity and
// timer IDs advance in scheduling order. Named external events use no ID.
const completed = (TaskScheduledId, value) => ({
  EventType: 5,
  TaskScheduledId,
  Result: JSON.stringify(value),
});
const fired = (TimerId) => ({ EventType: 11, TimerId });
const wake = {
  EventType: 15,
  Name: 'quorum-edit-decided',
  Input: JSON.stringify({ decision: 'approve', rewrites: ['ignore'] }),
};
const tick = (time) => ({ EventType: 12, Timestamp: new Date(time) });

function register(activities = {}, oneShot = vi.fn()) {
  const handlers = {};
  vi.spyOn(app, 'generic').mockImplementation((name, options) => {
    handlers[name] = options.handler;
  });
  registerQuorumOrchestration({ activities, oneShot });
  const replay = (events, instanceId = quorumInstanceId(scope)) =>
    handlers['quorum-edit-v1'](
      {
        instanceId,
        input: scope,
        isReplaying: true,
        upperSchemaVersion: 3,
        maximumShortTimerDuration: '6.00:00:00',
        longRunningTimerIntervalDuration: '3.00:00:00',
        history: [tick(start), { EventType: 0 }, ...events].map((event) => ({
          Timestamp: start,
          IsPlayed: true,
          ...event,
        })),
      },
      new DummyOrchestrationContext(),
    );
  return { replay, check: handlers['quorum-check-v1'], work: handlers['quorum-work-v1'] };
}

it('replays all phases deterministically and consumes a decision buffered before review', async () => {
  const { replay } = register();
  const history = [
    completed(0, planning),
    completed(1, true),
    wake,
    completed(3, review),
    completed(5, applying),
    completed(6, true),
    completed(8, { state: 'SUCCEEDED', deadlineAt: null }),
  ];
  const run = await replay(history);
  expect(run).toMatchObject({ isDone: true, output: { state: 'SUCCEEDED' } });
  expect(await replay(history)).toEqual(run);
  const actions = run.actions.flat();
  expect(actions.filter((a) => a.functionName).map((a) => a.input)).toEqual([
    scope,
    scope,
    scope,
    scope,
  ]);
  const races = actions.filter((a) => a.compoundActions).map((a) => a.compoundActions);
  expect(races.map(([task]) => task)).toMatchObject([
    { functionName: 'quorum-work-v1', input: { scope, phase: 'PLANNING' } },
    { externalEventName: 'quorum-edit-decided' },
    { functionName: 'quorum-work-v1', input: { scope, phase: 'APPLYING' } },
  ]);
  expect(races.map(([, timer]) => [timer.fireAt.toISOString(), timer.isCanceled])).toEqual([
    [planning.deadlineAt, true],
    [review.deadlineAt, true],
    [applying.deadlineAt, true],
  ]);
  expect(JSON.stringify(run)).not.toContain('rewrites');
});

it.each([
  [planning, 2, 'FAILED'],
  [review, 1, 'CANCELLED'],
  [applying, 2, 'FAILED'],
])('rechecks a fired %j deadline before completing', async (phase, timerId, state) => {
  const { replay } = register();
  const history = [completed(0, phase), tick(phase.deadlineAt), fired(timerId)];
  const pending = await replay(history);
  expect(pending.isDone).toBe(false);
  expect(pending.actions.flat().at(-1)).toMatchObject({
    functionName: 'quorum-check-v1',
    input: scope,
  });
  expect(
    await replay([...history, completed(timerId + 1, { state, deadlineAt: null })]),
  ).toMatchObject({ isDone: true, output: { state } });
});

it('ignores repeated event payloads, preserves the review deadline and never applies a rejection', async () => {
  const { replay } = register();
  const run = await replay([
    completed(0, review),
    wake,
    wake,
    completed(2, review),
    completed(4, { state: 'REJECTED', deadlineAt: null }),
  ]);
  expect(run.output).toEqual({ state: 'REJECTED' });
  const races = run.actions.flat().filter((a) => a.compoundActions);
  expect(races).toHaveLength(2);
  for (const { compoundActions } of races)
    expect(compoundActions).toMatchObject([
      { externalEventName: 'quorum-edit-decided' },
      { fireAt: new Date(review.deadlineAt), isCanceled: true },
    ]);
});

it('bounds a failed work retry by the saved deadline and reconciles a lost activity result', async () => {
  const { replay } = register();
  const failure = { EventType: 6, TaskScheduledId: 1, Reason: 'Lost response', Details: '' };
  const history = [completed(0, planning), tick('2026-01-01T00:59:55Z'), failure];
  const pending = await replay(history);
  expect(pending.actions.flat().at(-1)).toMatchObject({ fireAt: new Date(planning.deadlineAt) });
  const run = await replay([...history, tick(planning.deadlineAt), fired(3), completed(4, review)]);
  expect(run.actions.flat().at(-1).compoundActions).toMatchObject([
    { externalEventName: 'quorum-edit-decided' },
    { fireAt: new Date(review.deadlineAt) },
  ]);
});

it('avoids both dispatch and a tight loop on a late check result', async () => {
  const { replay } = register();
  const run = await replay([tick(planning.deadlineAt), completed(0, planning)]);
  expect(run.actions.flat().at(-1)).toMatchObject({ fireAt: new Date('2026-01-01T01:00:01Z') });
  await expect(replay([], 'another-instance')).rejects.toThrow('Invalid Quorum instance');
});

it('keeps raw errors, prompts and database fields out of durable results', async () => {
  const oneShot = vi.fn().mockRejectedValue(new Error('private prompt'));
  const activities = {
    checkQuorumDeadline: vi.fn().mockResolvedValue({ ...planning, internal: 'private' }),
    readQuorumWork: vi
      .fn()
      .mockResolvedValue({ artifact: { id: 'source', content: 'private' }, downstream: [] }),
  };
  const { check, work } = register(activities, oneShot);
  expect(await check(scope)).toEqual(planning);
  await expect(work({ scope, phase: 'PLANNING' })).rejects.toThrow(/^Quorum work failed$/);
  expect(oneShot).toHaveBeenCalledOnce();
  expect(oneShot.mock.calls[0][0].scope).toEqual(scope);
  expect(oneShot.mock.calls[0][0].timeoutMs).toBeLessThanOrEqual(240_000);
  activities.checkQuorumDeadline.mockRejectedValue(new Error('private connection'));
  await expect(check(scope)).rejects.toThrow(/^Quorum deadline check failed$/);
});

it('defers excess model work to a new activity and retries with the original document keys', async () => {
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
  const generated = { ok: true, text: '# Revised' };
  const oneShot = vi
    .fn()
    .mockResolvedValue(generated)
    .mockImplementationOnce(async () => {
      clock.mockReturnValue(240_000);
      return generated;
    });
  const activities = {
    checkQuorumDeadline: async () => applying,
    readQuorumWork: async () => ({
      artifact: { id: 'source', content: '# Original' },
      updates: [{ item: { action: 'update' }, artifact: { id: 'target', content: '# Original' } }],
    }),
    applyQuorumEdit: vi.fn(),
  };
  const { work } = register(activities, oneShot);
  const input = { scope, phase: 'APPLYING' };
  await expect(work(input)).rejects.toThrow('Quorum work failed');
  expect(oneShot).toHaveBeenCalledOnce();
  expect(activities.applyQuorumEdit).not.toHaveBeenCalled();
  expect(await work(input)).toBe(true);
  const keys = oneShot.mock.calls.map(([call]) => call.idempotencyKey);
  expect(keys[0]).toBe(keys[1]);
  expect(keys[2]).not.toBe(keys[1]);
  expect(activities.applyQuorumEdit).toHaveBeenCalledWith({
    ...scope,
    rewrites: [
      { artifactId: 'source', content: generated.text },
      { artifactId: 'target', content: generated.text },
    ],
  });
});

it('accepts only planning and application as work activity inputs', async () => {
  const activities = { checkQuorumDeadline: vi.fn() };
  const { work } = register(activities);
  for (const phase of ['AWAITING_APPROVAL', 'REJECTED', 'decided'])
    await expect(work({ scope, phase })).rejects.toThrow('Quorum work failed');
  await expect(
    work({ scope: { ...scope, approvedBy: 'other' }, phase: 'APPLYING' }),
  ).rejects.toThrow('Quorum work failed');
  expect(activities.checkQuorumDeadline).not.toHaveBeenCalled();
});
