import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createAzureApi } from '../../../azure-api/http.js';
import { createDatabase } from '../postgres/database.js';
import { createPostgresPlatform } from '../postgres/index.js';
import { deliverWorkflowSignals } from '../workflow-signals.js';
import { createQuorumSignalHandler } from '../quorum-workflow.js';
import { artifact, humanArtifactScope } from './artifact-fixture.js';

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

async function client(signal, quorumOnly = false) {
  const f = await humanArtifactScope(platform);
  const { intentId, projectId } = f.scope;
  const identity = {
    validateAccessToken: async (token) =>
      token === 'editor'
        ? f.actor
        : token === 'viewer'
          ? f.viewer
          : { userId: randomUUID(), groups: ['platform-admin'] },
  };
  const log = { warn: vi.fn(), error: vi.fn() };
  const origin = 'https://test.example.invalid';
  const handle = createAzureApi({
    platform: { ...platform, identity },
    workflow: signal ? { signal, quorumOnly } : undefined,
    origin,
    log,
  });
  const post = async (path, input, token = 'editor') => {
    const res = await handle(
      new Request(origin + '/api/projects/' + projectId + '/intents/' + intentId + '/' + path, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { authorization: 'Bearer ' + token } : {}),
        },
        body: JSON.stringify(input),
      }),
    );
    return { status: res.status, body: JSON.parse(res.body) };
  };
  const start = (body = { changeDescription: 'Change timing' }, token) =>
    post('artifacts/' + encodeURIComponent(f.source.logicalKey) + '/quorum-edit', body, token);
  const decide = (editId, body, token) => post('quorum-edits/' + editId + '/decision', body, token);
  return { ...f, start, decide, log, post };
}

it('leaves Quorum unavailable without a workflow listener and creates no blocking session', async () => {
  const f = await client();
  expect((await f.start()).status).toBe(501);
  expect(await platform.execution.listQuorumEdits(f.scope.intentId)).toEqual([]);
});

it('sends only scoped identifiers to a local planning and application listener', async () => {
  const signal = vi.fn(async ({ name, payload }) => {
    const actions = platform.controllerActivities;
    const edit = await actions.readQuorumEdit(payload);
    if (name === 'quorum-edit-requested') {
      await actions.recordQuorumPlan({ ...payload, plan: { items: [] } });
    } else if (edit.state === 'APPLYING') {
      await actions.applyQuorumEdit({
        ...payload,
        rewrites: [{ artifactId: edit.artifactId, content: '# Updated' }],
      });
    }
    return { accepted: true };
  });
  const f = await client(signal);
  expect((await f.start(undefined, null)).status).toBe(401);
  for (const token of ['viewer', 'admin'])
    expect((await f.start(undefined, token)).status).toBe(403);
  expect((await f.start({ changeDescription: 'fake', requestedBy: 'someone' })).status).toBe(400);
  expect(signal).not.toHaveBeenCalled();
  const { status, body } = await f.start();
  expect(status).toBe(202);
  expect(body).toMatchObject({
    state: 'PLANNING',
    requestedBy: f.actor.userId,
    artifactId: f.source.logicalKey,
  });
  for (const key of ['workflowRunId', 'callbackId', 'intentRunId', 'snapshotHash'])
    expect(body).not.toHaveProperty(key);
  expect((await f.decide(body.editId, { decision: 'approve' }, 'viewer')).status).toBe(403);
  expect((await f.decide(body.editId, { decision: 'approve', decidedBy: 'somebody' })).status).toBe(
    400,
  );
  const result = await f.decide(body.editId, { decision: 'approve', approvedArtifactIds: [] });
  expect(result).toMatchObject({
    status: 200,
    body: { state: 'APPLYING', decidedBy: f.actor.userId },
  });
  expect((await f.decide(body.editId, { decision: 'approve' })).status).toBe(409);
  expect(signal.mock.calls.map(([message]) => message.name)).toEqual([
    'quorum-edit-requested',
    'quorum-edit-decided',
  ]);
  const { payload } = signal.mock.calls[0][0];
  expect(payload).toEqual({ ...f.scope, editId: body.editId, runId: expect.any(String) });
  expect(signal.mock.calls[1][0].payload).toEqual(payload);
  expect((await platform.controllerActivities.readQuorumEdit(payload)).state).toBe('SUCCEEDED');
  expect(f.log.warn).not.toHaveBeenCalled();
});

it('keeps a committed request recoverable when immediate delivery fails', async () => {
  const first = vi.fn(async () => {
    throw new Error('transport unavailable');
  });
  const f = await client(first);
  const response = await f.start();
  expect(response.status).toBe(202);
  expect(f.log.warn).toHaveBeenCalledOnce();
  const executionId = f.scope.intentId;
  await pool.query(
    "UPDATE workflow_outbox SET lease_until=now()-interval '1 second' WHERE execution_id=$1",
    [executionId],
  );
  const signal = vi.fn(async () => ({ accepted: true }));
  expect(
    await deliverWorkflowSignals({ outbox: platform.outbox, executionId, workflow: { signal } }),
  ).toEqual({ delivered: 1 });
  expect(signal.mock.calls).toEqual(first.mock.calls);
  expect(await platform.execution.listQuorumEdits(executionId)).toHaveLength(1);
});

async function prepareLane() {
  const signal = vi.fn(async () => ({ accepted: true }));
  const f = await client(signal);
  const executionId = f.scope.intentId;
  const orchestratorRunId = 'captured-run';
  await platform.execution.updateExecution({ executionId, status: 'RUNNING', orchestratorRunId });
  const lane = { stageInstanceId: 'design-api', unitSlug: 'api', sectionIndex: 0 };
  const ownership = {
    stageInstanceId: lane.stageInstanceId,
    stageCallbackId: randomUUID(),
    orchestratorRunId,
  };
  const task = { ...f.scope, executionId, orchestratorRunId, ...lane, humanTaskId: 'review-api' };
  await platform.execution.putStage({
    executionId,
    ...lane,
    stageId: 'design',
    attempt: 1,
    state: 'PENDING',
  });
  await platform.execution.claimStageAttempt({ executionId, ownership });
  await platform.execution.updateStageState({
    executionId,
    ownership,
    stageInstanceId: lane.stageInstanceId,
    state: 'SUCCEEDED',
  });
  const check = { sensorId: 'lint', severity: 'blocking', fireOn: 'gate' };
  await platform.execution.recordSensorRun({
    executionId,
    ownership,
    ...lane,
    sensorId: 'lint',
    severity: 'blocking',
    kind: 'script',
    result: 'FAIL',
    plane: 'gate',
    held: true,
  });
  await platform.controllerActivities.openEngineGate({
    ...task,
    kind: 'validation',
    laneGate: true,
    attempt: 1,
    validation: {
      stageCallbackId: ownership.stageCallbackId,
      policy: {},
      sensors: [check],
      outputArtifacts: [],
    },
  });
  const answer = (data, token) => f.post('gates/review-api/answer', data, token);
  const spaceId = f.scope.projectId;
  await platform.membership.change({
    spaceId,
    userId: f.viewer.userId,
    actorId: f.actor.userId,
    role: 'member',
    before: await platform.membership.get(spaceId, f.viewer.userId),
    action: 'role-changed',
  });
  return { ...f, task, answer, signal };
}

it('records only authenticated owner overrides on evaluated lane gates', async () => {
  const f = await prepareLane();
  const decision = {
    status: 'approved',
    answer: { decision: 'override-and-approve', reason: 'Reviewed failure' },
  };
  expect((await f.answer(decision, 'viewer')).status).toBe(403);
  expect((await f.answer(decision, 'admin')).status).toBe(403);
  expect((await f.answer({ ...decision, answeredBy: 'someone' })).status).toBe(400);
  expect((await f.answer({ status: 'approved', answer: 'approve' })).status).toBe(400);
  expect(
    (await f.answer({ ...decision, answer: { ...decision.answer, reason: 'a'.repeat(301) } }))
      .status,
  ).toBe(400);
  expect((await f.answer({ ...decision, attachmentIds: ['attachment'] })).status).toBe(409);
  expect(f.signal).not.toHaveBeenCalled();
  const result = await f.answer(decision);
  expect(result).toMatchObject({
    status: 200,
    body: { unitSlug: 'api', sectionIndex: 0, answeredBy: f.actor.userId },
  });
  expect(result.body).not.toHaveProperty('validationOwnerHash');
  expect((await f.answer(decision)).status).toBe(409);
  expect(f.signal).toHaveBeenCalledOnce();
  await platform.controllerActivities.resumeHumanTask(f.task);
  await platform.controllerActivities.recordStageApproval({ ...f.task, attempt: 1 });
  const receipts = await platform.execution.listReceipts(f.scope.intentId);
  expect(receipts).toHaveLength(2);
  expect(receipts.every((row) => row.decidedBy === f.actor.userId && row.unitSlug === 'api')).toBe(
    true,
  );
});

it('allows a member to return a lane for changes with one gate-scoped steering record', async () => {
  const f = await prepareLane();
  const revision = {
    answer: { decision: 'request-changes', feedback: 'Revise' },
    status: 'rejected',
    steering: ' Check the API contract. ',
  };
  const results = await Promise.all([f.answer(revision, 'viewer'), f.answer(revision, 'viewer')]);
  expect(results.map((r) => r.status).toSorted()).toEqual([200, 409]);
  expect(f.signal).toHaveBeenCalledOnce();
  const records = await platform.execution.getExecutionRecords(f.scope.intentId);
  expect(records.steering).toMatchObject([
    {
      message: 'Check the API contract.',
      kind: 'gate-steer',
      targetGateId: f.task.humanTaskId,
      createdBy: f.viewer.userId,
    },
  ]);
  expect((await platform.controllerActivities.resumeHumanTask(f.task)).gate.status).toBe(
    'rejected',
  );
  expect(
    await platform.controllerActivities.recordStageApproval({ ...f.task, attempt: 1 }),
  ).toEqual({ ok: false, reason: 'request-changes' });
});

it('checks an entire batch at its answer route and rejects unsupported gate kinds', async () => {
  const f = await client(async () => ({ accepted: true }));
  const executionId = f.scope.intentId;
  const scope = { ...f.scope, executionId, orchestratorRunId: 'run' };
  await platform.execution.updateExecution({
    executionId,
    status: 'RUNNING',
    orchestratorRunId: 'run',
  });
  const units = [{ slug: 'api' }];
  const unitPlan = await platform.execution.putUnitPlan({ executionId, units, batches: [['api']] });
  await platform.execution.syncUnitRows({ executionId, units, sectionIndexes: [0] });
  await platform.execution.updateUnitState({
    executionId,
    sectionIndex: 0,
    slug: 'api',
    state: 'MERGED',
  });
  const task = { ...scope, sectionIndex: 0, humanTaskId: 'batch' };
  await platform.controllerActivities.openEngineGate({
    ...task,
    kind: 'approval',
    batch: { batchIndex: 0, unitPlan },
  });
  expect(
    (await f.post('gates/batch/answer', { answer: 'approve', status: 'approved' })).status,
  ).toBe(200);
  await platform.controllerActivities.resumeHumanTask(task);
  await platform.controllerActivities.openEngineGate({
    ...scope,
    humanTaskId: 'other',
    kind: 'approval',
  });
  expect((await f.post('gates/other/answer', { answer: 'approve' })).status).toBe(501);
  expect((await platform.execution.getHumanTask(executionId, 'other')).status).toBe('pending');
});

it('does not open an edit in the gap between a saved gate answer and its delayed resume', async () => {
  const f = await client(async () => ({ accepted: true }));
  const executionId = f.scope.intentId;
  const task = { ...f.scope, executionId, orchestratorRunId: 'run', humanTaskId: 'parked' };
  await platform.execution.updateExecution({
    executionId,
    status: 'RUNNING',
    orchestratorRunId: 'run',
  });
  await platform.controllerActivities.openEngineGate({ ...task, kind: 'approval' });
  await platform.execution.answerHumanTask({
    executionId,
    humanTaskId: task.humanTaskId,
    answer: 'approve',
    status: 'approved',
    answeredBy: f.actor.userId,
  });
  expect(await f.start()).toMatchObject({ status: 409, body: { code: 'gate_resume_pending' } });
  expect(await platform.execution.listQuorumEdits(executionId)).toEqual([]);
  expect((await platform.controllerActivities.resumeHumanTask(task)).gate.answer).toBe('approve');
});

async function parallelReview({ off = false } = {}) {
  const f = await client(async () => ({ accepted: true }));
  const executionId = f.scope.intentId;
  const scope = { ...f.scope, executionId, orchestratorRunId: 'section-run', sectionIndex: 0 };
  await platform.execution.updateExecution({
    executionId,
    status: 'RUNNING',
    orchestratorRunId: scope.orchestratorRunId,
  });
  const units = [{ slug: 'api' }, { slug: 'web' }];
  const batches = [['api', 'web']];
  const plan = { executionId, units, batches, walkingSkeleton: 'web' };
  const unitPlan = await platform.execution.putUnitPlan(plan);
  await platform.execution.syncUnitRows({ executionId, units, batches, sectionIndexes: [0] });
  const sectionStages = [{ parallelSection: 0, policy: { skeleton: off ? 'off' : 'on' } }];
  const captured = { unitPlan, sectionStages };
  const solo = { ...scope, humanTaskId: 'first', unitSlug: 'web' };
  const ladder = { ...scope, humanTaskId: 'mode' };
  const openSolo = async () => {
    await platform.execution.updateUnitState({
      executionId,
      sectionIndex: 0,
      slug: 'web',
      state: 'MERGED',
    });
    await platform.controllerActivities.openEngineGate({
      ...solo,
      kind: 'approval',
      skeleton: captured,
    });
  };
  const openLadder = (fields = {}) =>
    platform.controllerActivities.openEngineGate({
      ...ladder,
      kind: 'approval',
      ladder: { ...captured, ...(!off ? { skeletonTaskId: 'first' } : {}), ...fields },
    });
  const answer = (task, choice, token, status = 'answered') =>
    f.post('gates/' + task.humanTaskId + '/answer', { answer: choice, status }, token);
  const resume = (task) => platform.controllerActivities.resumeHumanTask(task);
  return { ...f, executionId, plan, unitPlan, solo, ladder, openSolo, openLadder, answer, resume };
}

it('requires a consumed walking skeleton approval before choosing how to run remaining lanes', async () => {
  const f = await parallelReview();
  await expect(f.openLadder()).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
  await f.openSolo();
  expect((await f.answer(f.solo, 'approve', 'viewer')).status).toBe(403);
  expect((await f.answer(f.solo, 'approve')).status).toBe(200);
  await f.resume(f.solo);
  await expect(f.openLadder({ skeletonTaskId: null })).rejects.toMatchObject({
    code: 'CONDITION_FAILED',
  });
  await f.openLadder();
  expect((await f.answer(f.ladder, 'autonomous', 'viewer')).status).toBe(403);
  expect((await f.answer(f.ladder, 'autonomous', 'editor', 'rejected')).status).toBe(400);
  expect((await f.answer(f.ladder, 'approve')).status).toBe(400);
  expect((await f.answer(f.ladder, { mode: 'autonomous' })).status).toBe(200);
  expect((await platform.execution.getUnitPlan(f.executionId)).autonomyMode).toBeNull();
  await Promise.all([f.resume(f.ladder), f.resume(f.ladder)]);
  expect(await platform.execution.getUnitPlan(f.executionId)).toMatchObject({
    ...f.plan,
    autonomyMode: 'autonomous',
  });
  expect(await platform.execution.getExecution(f.executionId)).toMatchObject({
    status: 'RUNNING',
    constructionAutonomyMode: 'autonomous',
    pendingHumanTaskId: null,
  });
  const events = await platform.execution.listEvents(f.executionId);
  expect(events.filter((event) => event.eventType === 'v2.units.autonomy_set')).toMatchObject([
    {
      sectionIndex: 0,
      detail: { choice: 'autonomous', decidedBy: f.actor.userId, skeletonTaskId: 'first' },
    },
  ]);
  expect(await f.openLadder()).toEqual({ humanTaskId: 'mode' });
});

it('never infers permission for autonomous lanes from contradictory fields or feedback', async () => {
  const f = await parallelReview({ off: true });
  await f.openLadder();
  for (const answer of [
    { decision: 'autonomous', mode: 'gated' },
    { decision: 'approve', freeText: 'autonomous' },
    { freeText: 'autonomous' },
    { mode: 'autonomous', choice: 'gated' },
    { decision: 'autonomous', freeText: 'gated' },
  ])
    expect((await f.answer(f.ladder, answer)).status).toBe(400);
  expect((await platform.execution.getHumanTask(f.executionId, 'mode')).status).toBe('pending');
  expect((await f.answer(f.ladder, { mode: 'gated', freeText: 'Review each batch.' })).status).toBe(
    200,
  );
  await f.resume(f.ladder);
  expect((await platform.execution.getUnitPlan(f.executionId)).autonomyMode).toBe('gated');
});

it('a revision request cannot authorize the remaining lanes', async () => {
  const f = await parallelReview();
  await f.openSolo();
  expect((await f.answer(f.solo, 'request-changes')).status).toBe(200);
  await f.resume(f.solo);
  await expect(f.openLadder()).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
});

it('honors a pinned skeleton-off policy and records gated mode without a solo gate', async () => {
  const f = await parallelReview({ off: true });
  await f.openLadder();
  expect((await f.answer(f.ladder, 'gated')).status).toBe(200);
  await f.resume(f.ladder);
  expect((await platform.execution.getUnitPlan(f.executionId)).autonomyMode).toBe('gated');
  expect(
    (await platform.execution.listUnits(f.executionId)).every((row) => row.state === 'PENDING'),
  ).toBe(true);
});

it.each([true, false])(
  'protects a replacement plan when the mode answer has committed: %s',
  async (answered) => {
    const f = await parallelReview({ off: true });
    await f.openLadder();
    if (answered) expect((await f.answer(f.ladder, 'autonomous')).status).toBe(200);
    const current = await platform.execution.putUnitPlan({ ...f.plan, walkingSkeleton: 'api' });
    if (answered)
      await expect(f.resume(f.ladder)).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
    else expect((await f.answer(f.ladder, 'autonomous')).status).toBe(409);
    expect(await platform.execution.getUnitPlan(f.executionId)).toEqual(current);
    expect((await platform.execution.getExecution(f.executionId)).status).toBe('WAITING');
    expect(await platform.execution.listEvents(f.executionId)).toEqual([]);
  },
);

it('refuses a mode change when the solo integration is no longer valid', async () => {
  const f = await parallelReview();
  await f.openSolo();
  await f.answer(f.solo, 'approve');
  await f.resume(f.solo);
  await f.openLadder();
  await platform.execution.updateUnitState({
    executionId: f.executionId,
    sectionIndex: 0,
    slug: 'web',
    state: 'FAILED',
  });
  expect((await f.answer(f.ladder, 'autonomous')).status).toBe(409);
  expect(await platform.execution.getUnitPlan(f.executionId)).toEqual(f.unitPlan);
});

const dispatch = (oneShot, activities = platform.controllerActivities) =>
  createQuorumSignalHandler({ activities, oneShot });
const generated = (text) => ({ ok: true, text });

it('drives a real request and decision through bounded prompts, a corrective retry and one atomic apply', async () => {
  const oneShot = vi.fn();
  const signal = vi.fn(dispatch(oneShot));
  const f = await client(signal);
  const original = '## A\nOriginal\n## B\nOriginal';
  await platform.knowledge.createArtifact(f.scope, artifact('source', 'source-stage', original));
  const revised = '## A\nRevised\n## B\nOriginal';
  const plan = {
    items: [
      { artifactId: f.consumer.logicalKey, action: 'update', proposedChange: 'Adjust time' },
      { artifactId: 'invented', action: 'update' },
    ],
  };
  oneShot
    .mockResolvedValueOnce(generated('Plan\n' + JSON.stringify(plan)))
    .mockResolvedValueOnce(generated('No headings'))
    .mockResolvedValueOnce(generated('```markdown\n' + revised + '\n```'))
    .mockResolvedValueOnce(generated('# Corrected schedule'));
  const {
    body: { editId },
  } = await f.start();
  const scope = signal.mock.calls[0][0].payload;
  const read = () => platform.controllerActivities.readQuorumEdit(scope);
  expect((await read()).plan.items).toMatchObject([{ artifactId: f.consumer.logicalKey }]);
  expect(oneShot).toHaveBeenCalledOnce();
  expect(oneShot.mock.calls[0][0].prompt).toContain(JSON.stringify(f.consumer.logicalKey));
  expect((await f.decide(editId, { decision: 'approve' })).status).toBe(200);
  expect(await read()).toMatchObject({
    state: 'SUCCEEDED',
    updatedArtifactIds: [f.consumer.logicalKey],
  });
  const calls = oneShot.mock.calls.map(([call]) => call);
  expect(calls).toHaveLength(4);
  expect(calls[2].prompt).toContain('YOUR PREVIOUS ATTEMPT WAS REJECTED');
  expect(calls[3].prompt).toContain(revised);
  expect(calls[3].prompt).toContain('Adjust time');
  expect(new Set(calls.map((call) => call.idempotencyKey)).size).toBe(4);
  for (const row of [f.source, f.consumer]) {
    const head = await platform.knowledge.getArtifactContent(f.scope, {
      artifactId: row.logicalKey,
    });
    expect(head.content).toBe(row === f.source ? revised : '# Corrected schedule');
  }
  const replay = dispatch(oneShot);
  for (const [message] of signal.mock.calls)
    expect(await replay(message)).toEqual({ accepted: true });
  expect(oneShot).toHaveBeenCalledTimes(4);
  expect(f.log.warn).not.toHaveBeenCalled();
});

it('does not dispatch an update after a rejection or for omitted or verify-only items', async () => {
  for (const decision of ['reject', 'approve']) {
    const oneShot = vi
      .fn()
      .mockResolvedValueOnce(generated('{"items":[]}'))
      .mockResolvedValueOnce(generated('# Revised'));
    const signal = vi.fn(dispatch(oneShot));
    const f = await client(signal);
    const {
      body: { editId },
    } = await f.start();
    await f.decide(editId, { decision });
    expect(oneShot).toHaveBeenCalledTimes(decision === 'approve' ? 2 : 1);
    const edit = await platform.controllerActivities.readQuorumEdit(
      signal.mock.calls[0][0].payload,
    );
    expect(edit.state).toBe(decision === 'approve' ? 'SUCCEEDED' : 'REJECTED');
  }
});

it('leaves transport errors pending, deduplicates concurrent deliveries and keeps retry keys stable', async () => {
  const oneShot = vi
    .fn()
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(generated('{"items":[]}'));
  const handler = vi.fn(dispatch(oneShot));
  const f = await client(handler);
  const {
    body: { editId },
  } = await f.start();
  expect(f.log.warn).toHaveBeenCalledOnce();
  const message = handler.mock.calls[0][0];
  expect(message.payload.editId).toBe(editId);
  expect((await platform.controllerActivities.readQuorumEdit(message.payload)).state).toBe(
    'PLANNING',
  );
  const retry = dispatch(oneShot);
  for (const change of [
    { name: 'human-task-answered' },
    { id: 'wrong' },
    { executionId: 'other' },
    { runId: 'other' },
  ])
    expect(await retry({ ...message, ...change })).toEqual({ accepted: false });
  await expect(
    retry({ ...message, payload: { ...message.payload, plan: { items: [] } } }),
  ).rejects.toMatchObject({ code: 'UNSUPPORTED_FIELD' });
  expect(await Promise.all([retry(message), retry(message)])).toEqual([
    { accepted: true },
    { accepted: true },
  ]);
  expect(oneShot).toHaveBeenCalledTimes(2);
  expect(oneShot.mock.calls[0]).toEqual(oneShot.mock.calls[1]);
  await pool.query(
    "UPDATE workflow_outbox SET lease_until=now()-interval '1 second' WHERE execution_id=$1",
    [f.scope.intentId],
  );
  expect(
    await deliverWorkflowSignals({
      outbox: platform.outbox,
      executionId: f.scope.intentId,
      workflow: { signal: retry },
    }),
  ).toEqual({ delivered: 1 });
  expect(oneShot).toHaveBeenCalledTimes(2);
});

it.each(['plan', 'source', 'downstream'])(
  'handles a permanent %s generation failure without exposing raw errors',
  async (failure) => {
    const oneShot = vi.fn();
    const signal = vi.fn(dispatch(oneShot));
    const f = await client(signal);
    const result = { ok: false, reason: 'Private provider detail' };
    const plan = JSON.stringify({
      items: [{ artifactId: f.consumer.logicalKey, action: 'update' }],
    });
    oneShot
      .mockResolvedValueOnce(generated(failure === 'plan' ? '{"no_items":true}' : plan))
      .mockResolvedValueOnce(failure === 'source' ? result : generated('# Changed'))
      .mockResolvedValueOnce(result);
    const {
      body: { editId },
    } = await f.start();
    if (failure !== 'plan') await f.decide(editId, { decision: 'approve' });
    const edit = await platform.controllerActivities.readQuorumEdit(
      signal.mock.calls[0][0].payload,
    );
    expect(edit.state).toBe(failure === 'downstream' ? 'SUCCEEDED' : 'FAILED');
    if (failure === 'downstream') {
      expect(edit.failedArtifactIds).toMatchObject([{ artifactId: f.consumer.logicalKey }]);
      const head = await platform.knowledge.getArtifactContent(f.scope, {
        artifactId: f.consumer.logicalKey,
      });
      expect(head.staleSince).toBeTruthy();
    } else {
      expect(edit.failureReason).toBe(failure === 'plan' ? 'plan_failed' : 'apply_failed');
      expect(
        (await platform.knowledge.getArtifactContent(f.scope, { artifactId: f.source.logicalKey }))
          .revision,
      ).toBe(1);
    }
    expect(
      JSON.stringify(await platform.execution.getExecutionRecords(f.scope.intentId)),
    ).not.toContain(result.reason);
    expect(f.log.warn).not.toHaveBeenCalled();
  },
);

it('stops a delayed application before generating another rewrite or publishing late content', async () => {
  const oneShot = vi.fn();
  const signal = vi.fn(dispatch(oneShot));
  const f = await client(signal);
  const plan = { items: [{ artifactId: f.consumer.logicalKey, action: 'update' }] };
  oneShot
    .mockResolvedValueOnce(generated(JSON.stringify(plan)))
    .mockImplementationOnce(async () => {
      const scope = signal.mock.calls[0][0].payload;
      await platform.controllerActivities.closeQuorumEdit({ ...scope, fromState: 'APPLYING' });
      return generated('# Late candidate');
    });
  const {
    body: { editId },
  } = await f.start();
  await f.decide(editId, { decision: 'approve' });
  expect(oneShot).toHaveBeenCalledTimes(2);
  expect(f.log.warn).not.toHaveBeenCalled();
  expect(
    (await platform.knowledge.getArtifactContent(f.scope, { artifactId: f.source.logicalKey }))
      .revision,
  ).toBe(1);
});

it.each(['gated', 'autonomous'])(
  'uses the %s choice to determine the remaining batch review scope',
  async (mode) => {
    const f = await parallelReview();
    await f.openSolo();
    await f.answer(f.solo, 'approve');
    await f.resume(f.solo);
    await f.openLadder();
    await f.answer(f.ladder, mode);
    await f.resume(f.ladder);
    await platform.execution.updateUnitState({
      executionId: f.executionId,
      sectionIndex: 0,
      slug: 'api',
      state: 'MERGED',
    });
    const unitPlan = await platform.execution.getUnitPlan(f.executionId);
    const task = { ...f.ladder, humanTaskId: 'batch' };
    const open = () =>
      platform.controllerActivities.openEngineGate({
        ...task,
        kind: 'approval',
        batch: { batchIndex: 0, unitPlan },
      });
    if (mode === 'autonomous') {
      await expect(open()).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
      expect((await platform.execution.getExecution(f.executionId)).status).toBe('RUNNING');
      return;
    }
    await open();
    await f.answer(task, 'request-changes');
    const { gate } = await f.resume(task);
    expect(gate.detail.unitSlugs).toEqual(['api']);
    const event = (await platform.execution.listEvents(f.executionId)).find(
      (row) => row.eventType === 'v2.units.batch_revision_requested',
    );
    expect(event.detail.unitSlugs).toEqual(['api']);
  },
);

it('a Quorum-only listener cannot answer or lease human gates and only claims its own host version', async () => {
  const signal = vi.fn(async () => ({ accepted: true }));
  const f = await client(signal, true);
  const executionId = f.scope.intentId;
  const orchestratorRunId = 'review-run';
  await platform.execution.updateExecution({ executionId, status: 'RUNNING', orchestratorRunId });
  const task = {
    ...f.scope,
    executionId,
    orchestratorRunId,
    humanTaskId: 'review',
    sectionIndex: 0,
  };
  const units = [{ slug: 'api' }];
  const unitPlan = await platform.execution.putUnitPlan({ executionId, units, batches: [['api']] });
  await platform.execution.syncUnitRows({ executionId, units, sectionIndexes: [0] });
  await platform.execution.updateUnitState({
    executionId,
    slug: 'api',
    sectionIndex: 0,
    state: 'MERGED',
  });
  await platform.controllerActivities.openEngineGate({
    ...task,
    kind: 'approval',
    batch: { unitPlan, batchIndex: 0 },
  });
  expect((await f.post('gates/review/answer', { answer: 'approve' })).status).toBe(501);
  expect((await platform.execution.getHumanTask(executionId, 'review')).status).toBe('pending');
  await platform.execution.answerHumanTask({
    executionId,
    humanTaskId: 'review',
    status: 'approved',
    answeredBy: f.actor.userId,
  });
  await platform.controllerActivities.resumeHumanTask(task);
  await platform.execution.updateExecution({ executionId, status: 'SUCCEEDED' });
  expect((await f.start()).status).toBe(202);
  expect(signal.mock.calls.map(([message]) => message.name)).toEqual(['quorum-edit-requested']);
  expect(await platform.outbox.claim({ executionId })).toMatchObject([
    { name: 'human-task-answered' },
  ]);

  const other = await createPostgresPlatform({
    pool,
    provider: 'local',
    binding: { ...platform.binding, workflowVersion: 'other-version' },
  });
  const isolated = await humanArtifactScope(other);
  await other.knowledge.requestQuorumEdit(isolated.scope, {
    actor: isolated.actor,
    artifactId: isolated.source.logicalKey,
    changeDescription: 'Separate host',
  });
  const claim = (host) =>
    host.outbox.claim({ executionId: isolated.scope.intentId, quorumOnly: true });
  expect(await claim(platform)).toEqual([]);
  expect(await claim(other)).toMatchObject([{ name: 'quorum-edit-requested' }]);
});
