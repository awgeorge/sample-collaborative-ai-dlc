import { artifact } from './artifact-fixture.js';
import { randomUUID } from 'node:crypto';
import { app } from '@azure/functions';
import { registerPlatformApi } from '../../../azure-api/functions.js';
import { intentRoute, intentInstanceId } from '../../../azure-api/intent-client.js';
import { beforeAll, afterAll, afterEach, expect, it, vi } from 'vitest';
import { createDatabase } from '../postgres/database.js';
import { createPostgresPlatform } from '../postgres/index.js';
import { conditionalFailure } from '../contracts.js';
import { intentFixture } from './intent-fixture.js';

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
afterEach(() => vi.restoreAllMocks());
afterAll(async () => pool?.end());

const fixture = (...args) => intentFixture(platform, ...args);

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
  const messages = await platform.outbox.claim({
    executionId: f.executionId,
    intentRoute: f.scope.route,
  });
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
  expect(await f.step()).toEqual({ state: 'FAILED' });
  expect((await f.read()).failureReason).toMatch(/pinned checks/);
  expect((await f.read()).pendingHumanTaskId).toBeNull();
  expect(f.dispatch).toHaveBeenCalledOnce();
});

it('rejects missing unit dependency evidence without dispatching a template', async () => {
  const f = await fixture([{ produces: ['unit-of-work-dependency'] }, { forEach: 'unit-of-work' }]);
  await f.start();
  await f.complete();
  expect(await f.step()).toEqual({ state: 'FAILED' });
  expect(f.dispatch).toHaveBeenCalledOnce();
});

it('retires the open producer gate if the dependency artifact changes under review', async () => {
  const f = await fixture([{ produces: ['unit-of-work-dependency'] }, { forEach: 'unit-of-work' }]);
  await f.start();
  const content = ['```yaml', 'units:', '  - name: base', '    depends_on: []', '```'].join('\n');
  const dag = await platform.knowledge.createArtifact(f.scope, {
    ...artifact('units', f.worker().stageInstanceId, content),
    artifactType: 'unit-of-work-dependency',
  });
  await f.complete();
  expect(await drive(f)).toBe('WAITING');
  const gate = (await f.read()).pendingHumanTaskId;
  await platform.knowledge.updateArtifact(f.scope, {
    artifactId: dag.logicalKey,
    expectedRevision: dag.revision,
    expectedHash: dag.contentHash,
    content: content.replace('base', 'changed'),
    editedBy: 'reviewer',
  });
  expect(await drive(f)).toBe('FAILED');
  expect((await f.read()).pendingHumanTaskId).toBeNull();
  expect((await f.execution.getExecutionRecords(f.executionId)).humanTasks).toMatchObject([
    { humanTaskId: gate, status: 'superseded' },
  ]);
  expect(f.dispatch).toHaveBeenCalledOnce();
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

async function host(f) {
  const taskHub = { name: 'IntentHub', account: 'intenttest' };
  f.scope.route = intentRoute(taskHub);
  const { projectId, intentId } = f.scope;
  const origin = 'https://test.example.invalid';
  const actors = {};
  for (const role of ['owner', 'viewer']) {
    const userId = await platform.identities.resolve({ issuer: origin, subject: randomUUID() });
    actors[role] = { userId, displayName: role };
    await platform.membership.change({
      spaceId: projectId,
      userId,
      role,
      actorId: actors.owner.userId,
      action: role === 'owner' ? 'space-created' : 'member-added',
    });
  }
  await platform.membership.setStageRoleOverride({
    spaceId: projectId,
    actorId: actors.owner.userId,
    override: false,
  });
  const functions = {};
  for (const kind of ['generic', 'http', 'timer'])
    vi.spyOn(app, kind).mockImplementation((name, options) => {
      functions[name] = options;
    });
  const client = {
    taskHubName: taskHub.name,
    getStatus: vi.fn().mockResolvedValue(null),
    startNew: vi.fn(async (name, { instanceId, input }) => {
      client.getStatus.mockResolvedValue({ name, instanceId, input, runtimeStatus: 'Running' });
      return instanceId;
    }),
    raiseEvent: vi.fn(),
  };
  const identity = { validateAccessToken: async (token) => actors[token] };
  const register = (overrides) =>
    registerPlatformApi({
      platform: { ...platform, identity },
      origin,
      taskHub,
      getClient: () => client,
      dispatchIntent: f.dispatch,
      ...overrides,
    });
  register();
  const post = async (path, input, user = 'owner') =>
    functions['platform-api'].handler(
      new Request(origin + '/api/projects/' + projectId + '/intents/' + intentId + '/' + path, {
        method: 'POST',
        headers: { authorization: 'Bearer ' + user, 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      }),
      {},
    );
  return {
    register,
    client,
    post,
    functions,
    taskHub,
    actors,
    step: () => functions['intent-step-v1'].handler(f.scope),
    relay: () => functions['intent-signals'].handler({}, {}),
  };
}

it('routes a trusted start, question, completion and approval through the registered host', async () => {
  const f = await fixture([{ humanValidation: 'required' }]);
  const h = await host(f);
  expect(h.functions).not.toHaveProperty('quorum-signals');
  await f.intent.schedule(f.scope);
  expect(await platform.outbox.claim({ executionId: f.executionId })).toEqual([]);
  expect(await platform.outbox.claim({ executionId: f.executionId, quorumOnly: true })).toEqual([]);
  expect(await platform.outbox.claim({ executionId: f.executionId, intentRoute: 'other' })).toEqual(
    [],
  );
  const other = await createPostgresPlatform({
    provider: 'local',
    pool,
    binding: { ...platform.binding, workflowVersion: 'other' },
  });
  expect(
    await other.outbox.claim({ executionId: f.executionId, intentRoute: f.scope.route }),
  ).toEqual([]);
  h.client.taskHubName = 'WrongHub';
  await expect(h.relay()).rejects.toMatchObject({ code: 'WORKFLOW_UNAVAILABLE' });
  expect(h.client.startNew).not.toHaveBeenCalled();
  h.client.taskHubName = h.taskHub.name;
  expect(await h.relay()).toEqual({ delivered: 1 });
  expect(h.client.startNew).toHaveBeenCalledWith('intent-run-v1', {
    instanceId: intentInstanceId(f.scope),
    input: f.scope,
  });
  expect(await h.step()).toEqual({ state: 'RUNNING' });
  expect(await h.step()).toEqual({ state: 'WAITING' });
  const task = await f.execution.createHumanTask({
    ...f.worker(),
    kind: 'question',
    prompt: 'Which environment?',
  });
  const path = 'gates/' + task.humanTaskId + '/answer';
  const input = { answer: { freeText: 'private answer' } };
  expect((await h.post(path, input, 'viewer')).status).toBe(403);
  expect((await h.post(path, { answer: { decision: 'override-and-approve' } })).status).toBe(400);
  expect(
    (await h.post(path, { answer: { perQuestion: [{ answer: 'Override-and-approve' }] } })).status,
  ).toBe(400);
  expect((await h.post(path, { answer: { answers: ['grant-autonomy'] } })).status).toBe(400);
  expect((await h.post(path, { answer: 'a'.repeat(66000) })).status).toBe(400);
  expect((await h.post('artifacts/source/quorum-edit', {})).status).toBe(501);
  const response = await h.post(path, input);
  expect(response.status).toBe(200);
  expect(JSON.parse(response.body).answeredBy).toBe(h.actors.owner.userId);
  expect(response.body).not.toContain(f.worker().ownership.stageCallbackId);
  expect((await h.post(path, input)).status).toBe(409);
  expect(await h.step()).toEqual({ state: 'WAITING' });
  await f.intent.completeStage(f.scope, f.result('WAITING_FOR_HUMAN'));
  expect(await h.relay()).toEqual({ delivered: 1 });
  expect(await h.step()).toEqual({ state: 'RUNNING' });
  expect(await h.step()).toEqual({ state: 'WAITING' });
  await f.execution.resumeStageRow(f.worker());
  await f.complete();
  expect(await h.relay()).toEqual({ delivered: 1 });
  expect(await h.step()).toEqual({ state: 'WAITING' });
  const reviewPath = 'gates/' + (await f.read()).pendingHumanTaskId + '/answer';
  const approve = { answer: { decision: 'approve' } };
  expect((await h.post(reviewPath, approve, 'viewer')).status).toBe(403);
  expect((await h.post(reviewPath, approve)).status).toBe(200);
  expect(await h.step()).toEqual({ state: 'SUCCEEDED' });
  expect(await h.relay()).toEqual({ delivered: 0 });
  expect(h.client.raiseEvent).toHaveBeenCalledTimes(4);
  for (const args of h.client.raiseEvent.mock.calls)
    expect(args).toEqual([
      intentInstanceId(f.scope),
      'intent-changed-v1',
      { id: expect.stringMatching(/^[a-f0-9]{64}$/) },
    ]);
});

it('refuses another route’s gate and cannot mix the dedicated Quorum and intent hosts', async () => {
  const f = await fixture();
  const h = await host(f);
  expect(() => h.register({ oneShot: vi.fn() })).toThrow('separate hosts');
  expect(() => h.register({ taskHub: null })).toThrow('task hub');
  expect(() => h.register({ dispatchIntent: null })).toThrow('dispatcher');
  f.scope.route = 'another';
  await f.start();
  await f.complete();
  await f.step();
  const task = (await f.read()).pendingHumanTaskId;
  expect(
    (await h.post('gates/' + task + '/answer', { answer: { decision: 'approve' } })).status,
  ).toBe(403);
  expect((await f.execution.getHumanTask(f.executionId, task)).status).toBe('pending');
  expect(h.client.raiseEvent).not.toHaveBeenCalled();
});

it('cancels before delivery without ever creating an instance', async () => {
  const f = await fixture();
  const h = await host(f);
  await f.intent.schedule(f.scope);
  expect(await f.intent.status(f.scope)).toEqual({ state: 'CREATED' });
  expect(await f.intent.cancel(f.scope)).toEqual({ state: 'CANCELLED' });
  expect(await h.relay()).toEqual({ delivered: 2 });
  expect(h.client.startNew).not.toHaveBeenCalled();
  expect(await h.step()).toEqual({ state: 'CANCELLED' });
  expect(f.dispatch).not.toHaveBeenCalled();
});

it('cancellation supersedes an unanswered question and wakes the host exactly once on retry', async () => {
  const f = await fixture([{}]);
  const h = await host(f);
  await f.intent.schedule(f.scope);
  await h.relay();
  await h.step();
  await h.step();
  const question = await f.execution.createHumanTask({
    ...f.worker(),
    kind: 'question',
    prompt: 'Still there?',
  });
  expect(await f.intent.status(f.scope)).toEqual({ state: 'WAITING' });
  await Promise.all([f.intent.cancel(f.scope), f.intent.cancel(f.scope)]);
  expect(await f.read()).toMatchObject({ status: 'CANCELLED', pendingHumanTaskId: null });
  expect(await f.execution.getHumanTask(f.executionId, question.humanTaskId)).toMatchObject({
    status: 'superseded',
  });
  expect(
    (await h.post('gates/' + question.humanTaskId + '/answer', { answer: 'late' })).status,
  ).toBe(409);
  await expect(
    f.execution.updateStageState({ ...f.worker(), state: 'SUCCEEDED' }),
  ).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
  await expect(
    f.intent.completeStage(f.scope, f.result('WAITING_FOR_HUMAN')),
  ).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
  expect(await h.relay()).toEqual({ delivered: 1 });
  expect(h.client.raiseEvent).toHaveBeenCalledOnce();
  expect(await h.step()).toEqual({ state: 'CANCELLED' });
});

it('preserves a committed answer without approving it when cancelled before consumption', async () => {
  const f = await fixture();
  await f.start();
  await f.complete();
  await f.step();
  const answer = await f.answer('approve');
  await f.intent.cancel(f.scope);
  expect(await f.step()).toEqual({ state: 'CANCELLED' });
  expect(await f.execution.getHumanTask(f.executionId, answer.humanTaskId)).toEqual(answer);
  expect(await f.execution.listReceipts(f.executionId)).toEqual([]);
});

it('cannot cancel the execution that replaced an earlier controller', async () => {
  const f = await fixture();
  await f.start();
  await f.execution.updateExecution({ executionId: f.executionId, orchestratorRunId: 'other' });
  expect(await f.intent.cancel(f.scope)).toEqual({ state: 'SUPERSEDED' });
  expect(await f.read()).toMatchObject({ status: 'RUNNING', orchestratorRunId: 'other' });
});

it('distinguishes missing evidence from gate conflicts and lost gate responses', async () => {
  const f = await fixture([{ humanValidation: 'required' }]);
  await f.start();
  await f.complete();
  const activities = {
    ...f.activities,
    openEngineGate: vi
      .fn()
      .mockRejectedValueOnce(conditionalFailure('conflict'))
      .mockImplementationOnce(async (input) => {
        await f.activities.openEngineGate(input);
        throw conditionalFailure('raced');
      }),
  };
  const race = () => f.intent.step(f.scope, { activities, dispatch: f.dispatch });
  await expect(race()).rejects.toThrow('conflict');
  expect((await f.read()).status).toBe('RUNNING');
  await expect(race()).rejects.toThrow('raced');
  expect((await f.read()).status).toBe('WAITING');
  expect(await f.step()).toEqual({ state: 'WAITING' });
  await f.answer('approve');
  expect(await f.step()).toEqual({ state: 'SUCCEEDED' });
});

it('records the pinned skip overlay without dispatching a skipped stage', async () => {
  const f = await fixture(
    [{}, { execution: 'CONDITIONAL', humanValidation: 'required' }, {}],
    (placements) => ({ skipStageIds: [placements[1].stageId] }),
  );
  await f.start();
  await f.complete();
  await f.step();
  await f.step();
  expect(f.call().stage.stageId).toBe(f.placements[2].stageId);
  const { stages } = await f.execution.getExecutionRecords(f.executionId);
  expect(stages.filter((s) => s.state === 'SKIPPED')).toMatchObject([
    { stageId: f.placements[1].stageId },
  ]);
  expect(f.dispatch).toHaveBeenCalledTimes(2);
});

async function managed() {
  const f = await fixture([{}]);
  const profile = randomUUID();
  const { workers } = f.intent;
  f.dispatch.mockImplementation((action) => workers.accept(action, profile));
  await f.start();
  return { ...f, workers, profile };
}

it('durably accepts one pinned job and closes the callback only with the matching worker checkpoint', async () => {
  const f = await managed();
  const { workers, profile } = f;
  expect(await workers.accept(f.call(), profile)).toEqual({ accepted: true });
  await expect(workers.accept({ ...f.call(), validationRound: 1 }, profile)).rejects.toMatchObject({
    code: 'CONDITION_FAILED',
  });
  await expect(workers.accept(f.call(), randomUUID())).rejects.toMatchObject({
    code: 'CONDITION_FAILED',
  });
  expect(await workers.claim(randomUUID())).toBeNull();
  const claims = (await Promise.all([workers.claim(profile), workers.claim(profile)])).filter(
    Boolean,
  );
  expect(claims).toHaveLength(1);
  const [ticket] = claims;
  await workers.prepare(ticket, { challenge: 'a'.repeat(64) });
  await expect(workers.prepare(ticket, { challenge: 'b'.repeat(64) })).rejects.toMatchObject({
    code: 'CONDITION_FAILED',
  });
  await f.execution.updateStageState({
    ...f.worker(),
    state: 'SUCCEEDED',
    cli: 'copilot',
    cliSessionId: 'saved',
  });
  await expect(f.intent.completeStage(f.scope, f.result())).rejects.toMatchObject({
    code: 'CONDITION_FAILED',
  });
  const checkpoint = {
    ref: 'opaque',
    sha256: 'f'.repeat(64),
    bytes: 100,
    dispatchId: f.call().idempotencyKey,
    stageInstanceId: f.worker().stageInstanceId,
    cli: 'copilot',
    cliSessionId: 'saved',
  };
  await workers.reserve(ticket, { sha256: checkpoint.sha256, bytes: checkpoint.bytes });
  await expect(
    workers.complete(ticket, f.result(), { ...checkpoint, cliSessionId: 'other' }),
  ).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
  expect(await f.step()).toEqual({ state: 'WAITING' });
  await workers.complete(ticket, f.result(), checkpoint);
  expect(await f.step()).toEqual({ state: 'SUCCEEDED' });
  expect((await workers.prepare(ticket)).job.state).toBe('stopping');
  await workers.release(ticket, true);
  expect(await workers.claim(profile)).toBeNull();
});

it.each(['cancel', 'timeout'])(
  'fences an expired lease, reconciles the same session and stops on %s',
  async (reason) => {
    const f = await managed();
    const { workers, profile } = f;
    const ticket = await workers.claim(profile);
    const challenge = 'e'.repeat(64);
    await workers.prepare(ticket, { challenge });
    await pool.query(
      'UPDATE process_records SET data=data || $3::jsonb WHERE execution_id=$1 AND record_key=$2',
      [
        f.executionId,
        ticket.sk,
        { availableAt: '2000-01-01', ...(reason === 'timeout' ? { deadline: '2000-01-01' } : {}) },
      ],
    );
    if (reason === 'cancel') await f.intent.cancel(f.scope);
    const retry = await workers.claim(profile);
    expect(retry).toMatchObject({
      sessionId: ticket.sessionId,
      grantId: ticket.grantId,
      state: 'sent',
      challenge,
    });
    await expect(workers.release(ticket)).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
    expect((await workers.prepare(retry)).job.state).toBe('stopping');
    expect(await f.step()).toEqual({ state: reason === 'cancel' ? 'CANCELLED' : 'FAILED' });
    await workers.release(retry, true);
  },
);

it('runs the worker timer only for the matching intent task hub and dispatcher', async () => {
  const f = await fixture();
  const h = await host(f);
  expect(h.functions['intent-workers']).toBeUndefined();
  const reconcile = vi.fn(async () => 'idle');
  const reconcileDelivery = vi.fn(async () => 'idle');
  const dispatchIntent = Object.assign(f.dispatch, {
    route: f.scope.route,
    reconcile,
    reconcileDelivery,
  });
  h.register({ dispatchIntent });
  const timer = h.functions['intent-workers'];
  expect(timer).toMatchObject({ schedule: '*/10 * * * * *', useMonitor: true });
  h.client.taskHubName = 'OtherHub';
  await timer.handler({}, {});
  expect(reconcile).not.toHaveBeenCalled();
  expect(reconcileDelivery).not.toHaveBeenCalled();
  h.client.taskHubName = h.taskHub.name;
  await timer.handler({}, {});
  expect(reconcile).toHaveBeenCalledTimes(4);
  expect(reconcileDelivery).toHaveBeenCalledOnce();
  expect(() => h.register({ dispatchIntent, taskHub: { ...h.taskHub, name: 'OtherHub' } })).toThrow(
    'route',
  );
});

async function drive(f) {
  for (let n = 0; n < 40; n++) {
    const outcome = await f.step();
    if (outcome.state !== 'RUNNING') return outcome.state;
  }
  throw new Error('No stable wait');
}
async function completeLane(f, call, state = 'SUCCEEDED') {
  const { stageInstanceId, stageCallbackId } = call.ownership;
  await f.execution.updateStageState({
    executionId: f.executionId,
    stageInstanceId,
    ownership: call.ownership,
    state,
  });
  return f.intent.completeStage(f.scope, { stageInstanceId, stageCallbackId, state });
}
async function lanes(meta = {}, lane = {}, after = []) {
  const f = await fixture(
    [{ produces: ['unit-of-work-dependency'] }, { forEach: 'unit-of-work', ...lane }, ...after],
    meta,
  );
  await f.start();
  const content = [
    '```yaml',
    'units:',
    ...['base', 'left', 'right', 'tail'].map(
      (name, i) =>
        '  - name: ' + name + '\n    depends_on: [' + ['', 'base', 'base', 'left, right'][i] + ']',
    ),
    '```',
  ].join('\n');
  await platform.knowledge.createArtifact(f.scope, {
    ...artifact('units', f.worker().stageInstanceId, content),
    artifactType: 'unit-of-work-dependency',
  });
  await f.complete();
  expect(await drive(f)).toBe('WAITING');
  expect(f.dispatch).toHaveBeenCalledOnce();
  expect((await f.execution.getUnitPlan(f.executionId)).batches).toEqual([
    ['base'],
    ['left', 'right'],
    ['tail'],
  ]);
  await f.answer('approve');
  expect(await drive(f)).toBe('WAITING');
  expect(f.call().stage).toMatchObject({ unitSlug: 'base', sectionIndex: 1 });
  return f;
}
async function fanout(f, mode = 'gated') {
  await f.complete();
  expect(await drive(f)).toBe('WAITING');
  expect((await f.read()).pendingHumanTaskId).toBeTruthy();
  await f.answer('approve');
  expect(await drive(f)).toBe('WAITING');
  await f.answer(mode);
  expect(await drive(f)).toBe('WAITING');
}

it('replays the sealed merge and consumed ladder choice after losing each reply', async () => {
  const f = await lanes();
  await f.complete();
  f.dispatch.integrate = vi
    .fn()
    .mockRejectedValueOnce(new Error('lost merge reply'))
    .mockResolvedValue({ ok: true, integrationResults: [] });
  await expect(drive(f)).rejects.toThrow('lost merge reply');
  expect(await drive(f)).toBe('WAITING');
  expect(f.dispatch.integrate).toHaveBeenCalledTimes(2);
  expect(f.dispatch.integrate.mock.calls[1]).toEqual(f.dispatch.integrate.mock.calls[0]);
  await f.answer('approve');
  await drive(f);
  await f.answer('autonomous');
  const activities = {
    ...f.activities,
    resumeHumanTask: async (input) => {
      await f.activities.resumeHumanTask(input);
      throw new Error('lost ladder reply');
    },
  };
  await expect(f.intent.step(f.scope, { activities, dispatch: f.dispatch })).rejects.toThrow(
    'lost ladder reply',
  );
  const approved = await f.execution.getUnitPlan(f.executionId);
  expect(approved.autonomyMode).toBe('autonomous');
  expect(await drive(f)).toBe('WAITING');
  expect(await f.execution.getUnitPlan(f.executionId)).toEqual(approved);
  expect(f.dispatch.mock.calls.slice(2).map(([c]) => c.stage.unitSlug)).toEqual(['left', 'right']);
});

it('schedules only ready lanes, gates integration by wave, and joins before the next stage', async () => {
  const f = await lanes({}, {}, [{}]);
  await fanout(f);
  const [left, right] = f.dispatch.mock.calls.slice(2).map(([c]) => c);
  expect([left.stage.unitSlug, right.stage.unitSlug]).toEqual(['left', 'right']);
  expect(left.stage.stageInstanceId).not.toBe(right.stage.stageInstanceId);
  await completeLane(f, right);
  await drive(f);
  expect(f.dispatch).toHaveBeenCalledTimes(4);
  expect((await f.read()).pendingHumanTaskId).toBeNull();
  await completeLane(f, left);
  await drive(f);
  expect((await f.read()).status).toBe('WAITING');
  await f.answer('approve');
  await drive(f);
  expect(f.call().stage.unitSlug).toBe('tail');
  await f.complete();
  await drive(f);
  await f.answer('approve');
  await drive(f);
  expect(f.call().stage.stageId).toBe(f.placements[2].stageId);
  await f.complete();
  expect(await drive(f)).toBe('SUCCEEDED');
  expect((await f.execution.listUnits(f.executionId)).map((l) => l.state)).toEqual(
    Array(4).fill('MERGED'),
  );
});

it('requires a new mode choice and distinct stage identities in a later section', async () => {
  const f = await lanes({}, {}, [{}, { forEach: 'unit-of-work', policy: { skeleton: 'off' } }]);
  await fanout(f, 'autonomous');
  await Promise.all(f.dispatch.mock.calls.slice(2).map(([c]) => completeLane(f, c)));
  await drive(f);
  expect(f.call().stage.unitSlug).toBe('tail');
  await f.complete();
  await drive(f);
  expect(f.call().stage.stageId).toBe(f.placements[2].stageId);
  await f.complete();
  expect(await drive(f)).toBe('WAITING');
  expect((await f.execution.getUnitPlan(f.executionId)).autonomyMode).toBeNull();
  expect((await f.read()).constructionAutonomyMode).toBeNull();
  await f.answer('gated');
  await drive(f);
  expect(f.call().stage).toMatchObject({ unitSlug: 'base', sectionIndex: 2 });
  expect(f.call().stage.stageInstanceId).not.toBe(
    f.dispatch.mock.calls[1][0].stage.stageInstanceId,
  );
  expect((await f.execution.getUnit(f.executionId, 1, 'base')).state).toBe('MERGED');
  expect((await f.execution.getUnit(f.executionId, 2, 'base')).state).toBe('RUNNING');
});

it('keeps lane questions independent and resumes exactly the answered callback', async () => {
  const f = await lanes();
  await fanout(f, 'autonomous');
  const [left, right] = f.dispatch.mock.calls.slice(2).map(([c]) => c);
  const ask = async (call) => {
    const { unitSlug, sectionIndex, stageInstanceId } = call.stage;
    const task = await f.execution.createHumanTask({
      executionId: f.executionId,
      ownership: call.ownership,
      kind: 'question',
      prompt: 'Which choice?',
      stageInstanceId,
      unitSlug,
      sectionIndex,
    });
    await f.intent.completeStage(f.scope, {
      state: 'WAITING_FOR_HUMAN',
      stageCallbackId: call.ownership.stageCallbackId,
      stageInstanceId,
    });
    return task;
  };
  const [a, b] = await Promise.all([ask(left), ask(right)]);
  expect((await f.read()).status).toBe('RUNNING');
  expect(await drive(f)).toBe('WAITING');
  await f.execution.answerHumanTask({
    executionId: f.executionId,
    humanTaskId: b.humanTaskId,
    status: 'answered',
    answer: 'yes',
    answeredBy: 'reviewer',
  });
  await drive(f);
  expect(f.dispatch).toHaveBeenCalledTimes(5);
  expect(f.call()).toMatchObject({
    stage: { unitSlug: 'right' },
    resumeHumanTaskId: b.humanTaskId,
  });
  expect(f.call().ownership.stageCallbackId).not.toBe(right.ownership.stageCallbackId);
  expect((await f.execution.getHumanTask(f.executionId, a.humanTaskId)).status).toBe('pending');
  await f.execution.resumeStageRow(f.worker());
  await f.complete();
  await drive(f);
  expect((await f.execution.getUnit(f.executionId, 1, 'right')).state).toBe('MERGED');
  expect(f.dispatch).toHaveBeenCalledTimes(5);
  await f.intent.cancel(f.scope);
  expect((await f.execution.getHumanTask(f.executionId, a.humanTaskId)).status).toBe('superseded');
  expect((await f.execution.getHumanTask(f.executionId, b.humanTaskId)).status).toBe('answered');
});

it('limits the runnable set and blocks dependents on incomplete multi-repository evidence', async () => {
  const f = await lanes({ maxParallelUnits: 1, repos: ['a', 'b'] });
  f.dispatch.integrate = vi.fn(async ({ unitSlug }) => ({
    ok: true,
    integrationResults: (unitSlug === 'right' ? ['a'] : ['a', 'b']).map((repo) => ({
      repo,
      merged: true,
    })),
  }));
  await fanout(f, 'autonomous');
  expect(f.dispatch).toHaveBeenCalledTimes(3);
  expect(f.call().stage.unitSlug).toBe('left');
  await f.complete();
  await drive(f);
  expect(f.call().stage.unitSlug).toBe('right');
  await f.complete();
  expect(await drive(f)).toBe('FAILED');
  expect((await f.execution.getUnit(f.executionId, 1, 'tail')).state).toBe('BLOCKED');
  expect(f.dispatch).toHaveBeenCalledTimes(4);
});

it('requires lane validation in autonomous mode and records separate stage approvals', async () => {
  const f = await lanes({}, { humanValidation: 'required' });
  const approve = async (slug) => {
    const task = (await f.execution.getExecutionRecords(f.executionId)).humanTasks.find(
      (t) => t.status === 'pending' && t.unitSlug === slug,
    );
    expect(task).toMatchObject({ kind: 'validation', laneGate: true, sectionIndex: 1 });
    await f.execution.answerHumanTask({
      executionId: f.executionId,
      humanTaskId: task.humanTaskId,
      status: 'answered',
      answer: { decision: 'approve' },
      answeredBy: 'reviewer',
    });
    await drive(f);
  };
  await f.complete();
  await drive(f);
  await approve('base');
  await f.answer('approve');
  await drive(f);
  await f.answer('autonomous');
  await drive(f);
  const branches = f.dispatch.mock.calls.slice(2).map(([c]) => c);
  await Promise.all(branches.map((c) => completeLane(f, c)));
  await drive(f);
  await approve('right');
  expect(f.dispatch).toHaveBeenCalledTimes(4);
  await approve('left');
  expect(f.call().stage.unitSlug).toBe('tail');
  expect((await f.execution.getExecutionRecords(f.executionId)).receipts).toHaveLength(4);
});

it('retries only the reviewed wave and fences its original callbacks', async () => {
  const f = await lanes();
  await fanout(f);
  const originals = f.dispatch.mock.calls.slice(2).map(([c]) => c);
  await Promise.all(originals.map((c) => completeLane(f, c)));
  await drive(f);
  const skeleton = await f.execution.getUnit(f.executionId, 1, 'base');
  await f.answer('request-changes');
  expect(await drive(f)).toBe('WAITING');
  expect(f.dispatch).toHaveBeenCalledTimes(6);
  for (const c of originals) {
    const row = await f.execution.getStage(f.executionId, c.stage.stageInstanceId);
    expect(row.attempt).toBe(1);
    expect(row.stageCallbackId).not.toBe(c.ownership.stageCallbackId);
    await expect(completeLane(f, c)).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
  }
  expect(await f.execution.getUnit(f.executionId, 1, 'base')).toEqual(skeleton);
});
