import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createDatabase } from '../postgres/database.js';
import { createPostgresExecutionRepository } from '../postgres/execution.js';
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
async function fixture({ executionId: suppliedId, sibling, unitSlug, sectionIndex } = {}) {
  const scope = sibling?.scope ?? { projectId: randomUUID(), intentId: randomUUID() };
  const lane = unitSlug ? { unitSlug, sectionIndex } : {};
  const executionId = suppliedId ?? scope.intentId;
  const ownership = {
    orchestratorRunId: 'run-1',
    stageInstanceId: unitSlug ? `design-${sectionIndex}-${unitSlug}` : 'design-1',
    stageCallbackId: randomUUID(),
  };
  const { stageInstanceId, orchestratorRunId, stageCallbackId } = ownership;
  const task = {
    ...scope,
    ...lane,
    executionId,
    stageInstanceId,
    orchestratorRunId,
    humanTaskId: randomUUID(),
  };
  const input = { ...task, attempt: 1 };
  if (!sibling) {
    await platform.knowledge.createProject({ projectId: scope.projectId, name: 'Review' });
    await platform.knowledge.ensureIntent({ ...scope, title: 'Release gate' });
    await platform.execution.createExecution({
      ...scope,
      executionId,
      orchestratorRunId,
      status: 'RUNNING',
    });
  }
  await platform.execution.putStage({
    ...lane,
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
      ...lane,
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
      ...(unitSlug ? { laneGate: true } : {}),
      validation: {
        stageCallbackId,
        policy: { learnings: 'on' },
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
  const resume = (fields = {}) =>
    platform.controllerActivities.resumeHumanTask({ ...task, ...fields });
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
  [
    'held despite a skip flag',
    {
      result: 'INCONCLUSIVE',
      applicability: 'NOT_APPLICABLE',
      held: true,
      detail: { notApplicable: true },
    },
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

it('refuses to bind artifact heads outside the locked execution', async () => {
  const f = await fixture({ executionId: randomUUID() });
  await f.sensor({ result: 'PASS' });
  await expect(f.open()).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
  expect(await f.gate()).toBeNull();
});

it('refuses a passing verdict marked as held', async () => {
  const f = await fixture();
  await f.sensor({ result: 'PASS', held: true });
  await expect(f.open()).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
  expect(await f.gate()).toBeNull();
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

const approve = (f, overrides = {}) =>
  platform.controllerActivities.recordStageApproval({ ...f.input, ...overrides });
const artifact = (f, id, stageInstanceId, content = 'First draft') =>
  platform.knowledge.createArtifact(f.scope, {
    id,
    artifactType: id,
    content,
    provenance: {
      executionId: f.input.executionId,
      stageInstanceId,
      unitSlug: f.input.unitSlug,
      sectionIndex: f.input.sectionIndex,
    },
  });

it('keeps lane approvals, overrides and artifact snapshots independent across a shared wait', async () => {
  const a = await fixture({ unitSlug: 'api', sectionIndex: 0 });
  const b = await fixture({ sibling: a, unitSlug: 'ui', sectionIndex: 0 });
  const { executionId, projectId, intentId, orchestratorRunId } = a.input;
  await a.sensor({ result: 'PASS' });
  await b.sensor();
  await artifact(a, 'design', a.input.stageInstanceId);
  await a.open();
  await artifact(b, 'design', b.input.stageInstanceId);
  await b.open();
  expect((await platform.execution.getExecution(executionId)).status).toBe('RUNNING');
  await platform.controllerActivities.openEngineGate({
    projectId,
    intentId,
    executionId,
    orchestratorRunId,
    humanTaskId: 'global',
    kind: 'approval',
  });
  expect(await b.answer('approve')).toBeNull();
  await Promise.all([
    a.answer('approve'),
    b.answer({ decision: 'override-and-approve', reason: 'Reviewed UI' }),
  ]);
  await Promise.all([a.resume(), b.resume()]);
  await Promise.all([approve(a), approve(b), approve(b)]);
  expect(await platform.execution.getExecution(executionId)).toMatchObject({
    status: 'WAITING',
    pendingHumanTaskId: 'global',
  });
  const receipts = await platform.execution.listReceipts(executionId);
  expect(receipts).toHaveLength(3);
  const heads = await platform.knowledge.readCurrentArtifactHeadHashes(a.scope);
  for (const f of [a, b]) {
    const { unitSlug, sectionIndex, stageInstanceId } = f.input;
    const { logicalKey, snapshotHash } = heads.find((head) => head.unitSlug === unitSlug);
    const receipt = await platform.execution.getReceipt(executionId, {
      kind: 'stage-approval',
      stageInstanceId,
      attempt: 1,
      unitSlug,
    });
    expect(receipt).toMatchObject({
      unitSlug,
      sectionIndex,
      detail: {
        approvedInputsScope: { stageInstanceId, unitSlug, sectionIndex },
        approvedInputs: [{ logicalKey, snapshotHash }],
      },
    });
    expect(receipt.detail).not.toHaveProperty('learnings');
  }
  expect(receipts.find((row) => row.kind === 'sensor-override')).toMatchObject({
    unitSlug: 'ui',
    sectionIndex: 0,
  });
  expect(
    (await platform.execution.listEvents(executionId)).map((row) => row.unitSlug).toSorted(),
  ).toEqual(['api', 'ui', 'ui']);
});

it('requires the exact lane and section through consumption and replay, even with no output', async () => {
  const f = await fixture({ unitSlug: 'core', sectionIndex: 1 });
  const other = await fixture({ sibling: f, unitSlug: 'core', sectionIndex: 2 });
  await f.sensor({ result: 'PASS' });
  await artifact(other, 'design', other.input.stageInstanceId);
  await expect(f.open({}, { laneGate: false })).rejects.toMatchObject({ code: 'INVALID_GATE' });
  await expect(f.open({}, { sectionIndex: undefined })).rejects.toMatchObject({
    code: 'INVALID_GATE',
  });
  await f.open({ outputArtifacts: [{ artifact: 'design' }] });
  expect((await f.gate()).findings).toMatchObject([{ code: 'required_artifact_missing' }]);
  await f.answer({ decision: 'override-and-approve', reason: 'No design required' });
  for (const fields of [{ sectionIndex: undefined }, { sectionIndex: 2 }, { unitSlug: 'other' }])
    await expect(f.resume(fields)).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
  await f.resume();
  await approve(f);
  for (const fields of [{ sectionIndex: undefined }, { sectionIndex: 2 }, { unitSlug: 'other' }])
    await expect(approve(f, fields)).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
  const [receipt] = await platform.execution.listReceipts(f.input.executionId);
  expect(receipt.detail).toMatchObject({
    approvedInputsScope: { unitSlug: 'core', sectionIndex: 1 },
    approvedInputs: [],
  });
});

it('freezes only reviewed stage inputs once, then records the learning from that receipt', async () => {
  const f = await fixture();
  const { executionId, stageInstanceId, humanTaskId } = f.input;
  await artifact(f, 'design', stageInstanceId);
  await artifact(f, 'plan', 'another-stage');
  const [head] = (await platform.knowledge.readCurrentArtifactHeadHashes(f.scope)).filter(
    (item) => item.stageInstanceId === stageInstanceId,
  );
  await f.sensor({ result: 'PASS' });
  await f.open({ outputArtifacts: ['design'] });
  await f.answer({ decision: 'approve', learnings: 'Keep a revision history.' });
  expect(platform.execution.recordStageApproval).toBeUndefined();
  await expect(approve(f)).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
  await f.resume();
  await expect(platform.controllerActivities.recordGateLearning(f.input)).rejects.toMatchObject({
    code: 'CONDITION_FAILED',
  });
  const results = await Promise.all([approve(f), approve(f)]);
  expect(results[0]).toEqual({ ok: true, choice: 'approve' });
  expect(results[1]).toEqual(results[0]);
  const receipts = await platform.execution.listReceipts(executionId);
  expect(receipts).toMatchObject([
    {
      kind: 'stage-approval',
      stageInstanceId,
      attempt: 1,
      humanTaskId,
      choice: 'approve',
      decidedBy: 'reviewer',
      decidedByName: 'Ada',
      boundDigest: (await f.gate()).validationEvidenceHash,
      detail: {
        approvedInputs: [{ logicalKey: head.logicalKey, snapshotHash: head.snapshotHash }],
        approvedInputsScope: { stageInstanceId, sectionIndex: null, unitSlug: null },
        observedInputsOutOfScope: 1,
        learnings: 'offered',
      },
    },
  ]);
  expect(await platform.execution.listEvents(executionId)).toMatchObject([
    { eventType: 'v2.stage.validated', stageInstanceId },
  ]);
  await artifact(f, 'design', stageInstanceId, 'Edited after approval');
  expect(await approve(f)).toEqual(results[0]);
  expect(await platform.execution.listReceipts(executionId)).toEqual(receipts);
  expect(await platform.controllerActivities.recordGateLearning(f.input)).toMatchObject({
    ok: true,
  });
  expect(await platform.knowledge.getLearningRules(f.scope)).toMatchObject([
    {
      content: 'Keep a revision history.',
      recorded_by: 'reviewer',
    },
  ]);
});

it('writes one sensor receipt, approval and audit for a mixed override', async () => {
  const f = await fixture();
  await f.sensor({
    held: true,
    applicability: 'APPLICABLE',
    detail: {
      files: [
        { file: 'a.js', result: 'PASS' },
        { file: 'b.js', result: 'FAIL', detail: { reason: 'Check imports' } },
      ],
    },
  });
  await f.open({ policy: { planApproval: 'required', learnings: 'on' } });
  expect((await f.gate()).findings).toContainEqual(
    expect.objectContaining({ code: 'sensor_gate_blocking', quote: 'b.js: Check imports' }),
  );
  const reason = 'Approved after inspection';
  await f.answer({ decision: 'override-and-approve', reason: '  ' + reason + '  ' });
  await f.resume();
  const { executionId, humanTaskId } = f.input;
  const results = await Promise.all([approve(f), approve(f)]);
  expect(results[0]).toEqual({ ok: true, choice: 'override-and-approve' });
  expect(results[1]).toEqual(results[0]);
  const rows = await platform.execution.listReceipts(executionId);
  expect(rows).toHaveLength(2);
  const common = {
    attempt: 1,
    decidedBy: 'reviewer',
    decidedByName: 'Ada',
    humanTaskId,
    choice: 'override-and-approve',
  };
  const sensorDetail = {
    reason,
    blockingSensorOverride: true,
    sensorIds: ['lint'],
    sensors: [{ sensorId: 'lint', result: 'FAIL', reason: 'b.js: Check imports' }],
  };
  expect(rows.find((row) => row.kind === 'stage-approval')).toMatchObject({
    ...common,
    detail: { findingCodes: ['plan_approval_missing'], reason, learnings: 'none' },
  });
  expect(rows.find((row) => row.kind === 'sensor-override')).toMatchObject({
    ...common,
    detail: { ...sensorDetail, findingCodes: ['sensor_gate_blocking'] },
  });
  const events = await platform.execution.listEvents(executionId);
  expect(events).toHaveLength(2);
  expect(events.find((event) => event.eventType === 'v2.gate.override')).toMatchObject({
    actor: 'Ada',
    detail: {
      ...sensorDetail,
      findingCodes: ['plan_approval_missing', 'sensor_gate_blocking'],
      receiptKinds: ['stage-approval', 'sensor-override'],
    },
  });
});

it('cannot enable the learning ritual through gate fields or an answer when the pinned policy disables it', async () => {
  const f = await fixture();
  await f.sensor({ result: 'PASS' });
  const policy = { learnings: 'off' };
  await expect(f.open({ policy }, { learningsRitual: true })).rejects.toMatchObject({
    code: 'CONDITION_FAILED',
  });
  await f.open({ policy });
  await f.answer({ decision: 'approve', learnings: 'Not requested' });
  await f.resume();
  expect(await approve(f)).toEqual({ ok: true, choice: 'approve' });
  const [receipt] = await platform.execution.listReceipts(f.input.executionId);
  expect(receipt.detail).not.toHaveProperty('learnings');
  await expect(platform.controllerActivities.recordGateLearning(f.input)).rejects.toMatchObject({
    code: 'CONDITION_FAILED',
  });
});

it('returns a revision without authorizing the stage', async () => {
  const f = await fixture();
  await f.sensor();
  await f.open();
  await f.answer('request-changes', { status: 'rejected' });
  await f.resume();
  expect(await approve(f)).toEqual({ ok: false, reason: 'request-changes' });
  expect(await platform.execution.listReceipts(f.input.executionId)).toEqual([]);
  expect(await platform.execution.listEvents(f.input.executionId)).toEqual([]);
});

it('retires unfinished learning work if a new dispatch replaces the approved callback', async () => {
  const f = await fixture();
  await f.sensor({ result: 'PASS' });
  await f.open();
  await f.answer({ decision: 'approve', learnings: 'Keep a revision history.' });
  await f.resume();
  await approve(f);
  await platform.execution.claimStageAttempt({
    executionId: f.input.executionId,
    ownership: { ...f.ownership, stageCallbackId: randomUUID() },
  });
  await expect(platform.controllerActivities.recordGateLearning(f.input)).rejects.toMatchObject({
    code: 'CONDITION_FAILED',
  });
  expect(await platform.knowledge.getLearningRules(f.scope)).toEqual([]);
});

it('rolls back the entire override when the final audit write fails and retries from the saved answer', async () => {
  const f = await fixture();
  await f.sensor();
  await f.open();
  await f.answer({ decision: 'override-and-approve', reason: 'Reviewed the warning' });
  await f.resume();
  const original = await f.gate();
  const { executionId } = f.input;
  const faulty = createPostgresExecutionRepository(
    {
      connect: async () => {
        const client = await pool.connect();
        return {
          query: async (sql, params) => {
            if (params?.[2]?.eventType === 'v2.stage.validated')
              throw new Error('Audit write unavailable');
            return client.query(sql, params);
          },
          release: (discard) => client.release(discard),
        };
      },
    },
    { binding: platform.binding },
  );
  await expect(faulty.recordStageApproval(f.input)).rejects.toThrow('Audit write unavailable');
  expect(await platform.execution.listReceipts(executionId)).toEqual([]);
  expect(await platform.execution.listEvents(executionId)).toEqual([]);
  expect(await f.gate()).toEqual(original);
  expect(await approve(f)).toEqual({ ok: true, choice: 'override-and-approve' });
  expect(await platform.execution.listReceipts(executionId)).toHaveLength(2);
  expect(await platform.execution.listEvents(executionId)).toHaveLength(2);
});

it('cannot upgrade an earlier unevaluated gate into an approval', async () => {
  const f = await fixture();
  await platform.controllerActivities.openEngineGate({
    ...f.input,
    kind: 'validation',
    options: ['approve', 'request-changes'],
  });
  await f.answer('approve');
  await f.resume();
  await expect(approve(f)).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
  expect(await platform.execution.listReceipts(f.input.executionId)).toEqual([]);
});

it.each(['sensor', 'artifact', 'callback', 'withdrawal', 'replacement run', 'cancellation'])(
  'refuses a stale approval after a change to %s',
  async (change) => {
    const f = await fixture();
    const { executionId, stageInstanceId } = f.input;
    await f.sensor({ result: 'PASS' });
    await f.open();
    await f.answer('approve');
    await f.resume();
    if (change === 'sensor') await f.sensor();
    if (change === 'artifact') await artifact(f, 'design', stageInstanceId);
    if (change === 'callback')
      await platform.execution.claimStageAttempt({
        executionId,
        ownership: { ...f.ownership, stageCallbackId: randomUUID() },
      });
    if (change === 'withdrawal')
      await platform.execution.appendEvent({
        executionId,
        stageInstanceId,
        type: 'v2.plan.changes_requested',
        actor: 'reviewer',
      });
    if (change === 'replacement run')
      await platform.execution.updateExecution({ executionId, orchestratorRunId: 'replacement' });
    if (change === 'cancellation')
      await platform.execution.updateExecution({ executionId, status: 'CANCELLED' });
    await expect(approve(f)).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
    expect(await platform.execution.listReceipts(executionId)).toEqual([]);
  },
);

it('rejects substituted authority and a conflicting existing receipt', async () => {
  const f = await fixture();
  await f.sensor({ result: 'PASS' });
  await f.open();
  await f.answer('approve');
  await f.resume();
  for (const field of [
    'choice',
    'decidedBy',
    'detail',
    'findings',
    'producedHeads',
    'sensorVerdicts',
  ])
    await expect(approve(f, { [field]: 'forged' })).rejects.toMatchObject({
      code: 'UNSUPPORTED_FIELD',
    });
  for (const field of [
    'projectId',
    'intentId',
    'humanTaskId',
    'stageInstanceId',
    'orchestratorRunId',
    'attempt',
  ])
    await expect(
      approve(f, { [field]: field === 'attempt' ? 2 : 'different' }),
    ).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
  const prior = await platform.execution.putReceipt({
    executionId: f.input.executionId,
    kind: 'stage-approval',
    stageInstanceId: f.input.stageInstanceId,
    humanTaskId: 'earlier',
    attempt: 1,
    choice: 'approve',
    decidedBy: 'reviewer',
  });
  await expect(approve(f)).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
  expect(await platform.execution.listReceipts(f.input.executionId)).toEqual([prior]);
  expect(await platform.execution.listEvents(f.input.executionId)).toEqual([]);
});
