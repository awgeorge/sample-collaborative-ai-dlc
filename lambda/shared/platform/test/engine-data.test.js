import { afterAll, beforeAll, expect, it } from 'vitest';
import { randomUUID, generateKeyPairSync, sign } from 'node:crypto';
import { createStoreGateway } from '../../engine-data/store-gateway.js';
import { issueGatewayGrant, verifyGatewayGrant } from '../../gateway-grant.js';
import { stageInstanceId as planStageInstanceId } from '../../v2-execution-plan.js';
import { createDatabase } from '../postgres/database.js';
import { createPlatform } from '../index.js';
import { deliverWorkflowSignals } from '../workflow-signals.js';

let pool, platform;
const keys = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const keyId = 'local-conformance-key';
beforeAll(async () => {
  pool = createDatabase({
    provider: 'local',
    connectionString: process.env.PLATFORM_TEST_DATABASE,
  });
  platform = await createPlatform({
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
afterAll(async () => {
  await pool?.end();
});
const fixture = async ({ claimed = true } = {}) => {
  const executionId = randomUUID();
  const instanceId = planStageInstanceId('workflow@1', 'stage');
  const scope = {
    mode: 'stage',
    executionId,
    projectId: randomUUID(),
    intentId: executionId,
    stageId: 'stage',
    orchestratorRunId: 'run-1',
    stageCallbackId: 'callback-1',
  };
  const ownership = {
    orchestratorRunId: 'run-1',
    stageCallbackId: 'callback-1',
    stageInstanceId: instanceId,
  };
  await platform.execution.createExecution({
    executionId,
    projectId: scope.projectId,
    intentId: scope.intentId,
    workflowId: 'workflow',
    workflowVersion: 1,
    status: 'RUNNING',
    orchestratorRunId: 'run-1',
    customMcpServers: { private: { env: { TOKEN: 'test-only-secret' } } },
  });
  if (claimed) {
    await platform.execution.claimStageAttempt({ executionId, ownership, stageId: 'stage' });
    await platform.execution.putStage({
      executionId,
      ownership,
      stageInstanceId: instanceId,
      stageId: 'stage',
      stageCallbackId: 'callback-1',
      state: 'RUNNING',
    });
  }
  const grant = await issueGatewayGrant(scope, {
    keyId,
    sign: async (bytes) => sign('sha256', bytes, keys.privateKey),
    ttlSeconds: 60,
  });
  const gateway = (store = platform.execution) =>
    createStoreGateway({
      verifyGrant: (token) =>
        verifyGatewayGrant(token, {
          publicKeyFor: async (id) => (id === keyId ? keys.publicKey : null),
          isRetired: async () => false,
        }),
      createStore: () => store,
      atomicStageWrites: true,
      env: { RUNTIME_MCP_CREDENTIALS: 'gateway_only' },
    });
  return { executionId, instanceId, scope, ownership, grant, gateway };
};

it('uses the existing signed engine-data operation contracts over PostgreSQL with scope denial and secret projection', async () => {
  const f = await fixture();
  const gateway = f.gateway();
  expect(
    await gateway({ op: 'store.getExecution', args: [f.executionId], grant: f.grant }),
  ).toMatchObject({ ok: true });
  const metadata = await gateway({
    op: 'store.getExecution',
    args: [f.executionId],
    grant: f.grant,
  });
  expect(JSON.stringify(metadata)).not.toContain('test-only-secret');
  expect(
    await gateway({ op: 'store.getExecution', args: ['another-execution'], grant: f.grant }),
  ).toMatchObject({ error: { code: 'scope_mismatch' } });
  expect(
    await gateway({ op: 'store.getExecution', args: [f.executionId], grant: 'forged' }),
  ).toMatchObject({ error: { code: 'grant_invalid' } });
  expect(
    await gateway({
      op: 'store.getQuorumEdit',
      args: [f.executionId, 'missing-edit'],
      grant: f.grant,
    }),
  ).toMatchObject({ error: { code: 'op_unavailable' } });
  expect(
    await gateway({
      op: 'store.appendOutput',
      args: [
        { executionId: f.executionId, stageInstanceId: f.instanceId, content: 'observed output' },
      ],
      grant: f.grant,
    }),
  ).toMatchObject({ ok: true, result: { content: 'observed output' } });
});

it('binds gate sensor evidence to the signed callback and the stored attempt', async () => {
  const f = await fixture();
  const gateway = f.gateway();
  const write = () =>
    gateway({
      op: 'store.recordSensorRun',
      grant: f.grant,
      args: [
        {
          executionId: f.executionId,
          stageInstanceId: f.instanceId,
          sensorId: 'type-check',
          kind: 'script',
          severity: 'blocking',
          result: 'INCONCLUSIVE',
          plane: 'gate',
          applicability: 'UNKNOWN',
          attempt: 42,
          ownerHash: 'forged',
        },
      ],
    });
  expect(await write()).toMatchObject({
    ok: true,
    result: {
      plane: 'gate',
      applicability: 'UNKNOWN',
      attempt: 0,
      ownerHash: expect.stringMatching(/^[a-f0-9]{64}$/),
    },
  });
  await platform.execution.updateStageState({
    executionId: f.executionId,
    stageInstanceId: f.instanceId,
    state: 'SUCCEEDED',
  });
  await platform.execution.claimStageAttempt({
    executionId: f.executionId,
    ownership: { ...f.ownership, stageCallbackId: 'replacement' },
  });
  expect(await write()).toMatchObject({ error: { code: 'CONDITION_FAILED' } });
  const runs = await platform.execution.listSensorRuns(f.executionId);
  expect(runs).toHaveLength(1);
  expect(runs[0]).not.toHaveProperty('stageCallbackId');
  expect(runs[0]).not.toHaveProperty('orchestratorRunId');
});

it('carries a signed sensor result through human override, delivery, receipt and learning', async () => {
  const f = await fixture();
  const { executionId, grant, ownership } = f;
  const { projectId, intentId } = f.scope;
  const { stageInstanceId, stageCallbackId, orchestratorRunId } = ownership;
  const gateway = f.gateway();
  const controller = platform.controllerActivities;
  const task = {
    projectId,
    intentId,
    executionId,
    stageInstanceId,
    orchestratorRunId,
    humanTaskId: randomUUID(),
  };
  const input = { ...task, attempt: 0 };
  await platform.knowledge.createProject({ projectId, name: 'Review' });
  await platform.knowledge.ensureIntent({ projectId, intentId, title: 'Signed worker' });
  expect(
    await gateway({
      op: 'store.recordSensorRun',
      grant,
      args: [
        {
          executionId,
          stageInstanceId,
          sensorId: 'lint',
          kind: 'script',
          severity: 'blocking',
          plane: 'gate',
          applicability: 'APPLICABLE',
          held: true,
          result: 'FAIL',
          detail: { reason: 'Unused import' },
        },
      ],
    }),
  ).toMatchObject({ ok: true });
  expect(
    await gateway({
      op: 'store.updateStageState',
      grant,
      args: [{ executionId, stageInstanceId, ownership, state: 'SUCCEEDED' }],
    }),
  ).toMatchObject({ ok: true });
  await controller.openEngineGate({
    ...input,
    kind: 'validation',
    learningsRitual: true,
    validation: {
      stageCallbackId,
      policy: {},
      outputArtifacts: [],
      sensors: [{ sensorId: 'lint', severity: 'blocking', fireOn: 'gate' }],
    },
  });
  const decision = {
    executionId,
    humanTaskId: task.humanTaskId,
    answeredBy: 'reviewer',
    status: 'answered',
  };
  expect(await platform.execution.answerHumanTask({ ...decision, answer: 'approve' })).toBeNull();
  const answer = {
    decision: 'override-and-approve',
    reason: 'Known exception',
    learnings: 'Review generated imports.',
  };
  await platform.execution.answerHumanTask({ ...decision, answer });
  const delivery = await deliverWorkflowSignals({
    executionId,
    outbox: platform.outbox,
    workflow: {
      async signal({ runId, payload }) {
        if (runId !== orchestratorRunId || payload.humanTaskId !== task.humanTaskId)
          return { accepted: false };
        await controller.resumeHumanTask(task);
        return { accepted: true };
      },
    },
  });
  expect(delivery.delivered).toBe(1);
  await controller.recordStageApproval(input);
  await controller.recordGateLearning(input);
  for (const kind of ['sensor-override', 'stage-approval']) {
    expect(
      await gateway({
        op: 'store.getReceipt',
        grant,
        args: [executionId, { kind, stageInstanceId, attempt: 0 }],
      }),
    ).toMatchObject({
      ok: true,
      result: {
        kind,
        decidedBy: 'reviewer',
        choice: answer.decision,
        detail:
          kind === 'stage-approval'
            ? { learnings: 'offered' }
            : { reason: answer.reason, sensorIds: ['lint'] },
      },
    });
  }
  expect(await platform.knowledge.getLearningRules({ projectId, intentId })).toMatchObject([
    { content: answer.learnings, recorded_by: 'reviewer' },
  ]);
});

it('fences a late output atomically when cancellation lands after gateway authorization', async () => {
  const f = await fixture();
  const gateway = f.gateway({
    ...platform.execution,
    appendOutput: async (input) => {
      await platform.execution.updateExecution({
        executionId: f.executionId,
        status: 'CANCELLED',
        ifOrchestratorRunId: 'run-1',
      });
      return platform.execution.appendOutput(input);
    },
  });
  expect(
    await gateway({
      op: 'store.appendOutput',
      args: [
        { executionId: f.executionId, stageInstanceId: f.instanceId, content: 'must not persist' },
      ],
      grant: f.grant,
    }),
  ).toMatchObject({ error: { name: 'ConditionalCheckFailedException' } });
  expect(await platform.execution.getOutputs(f.executionId)).toEqual([]);
});

it('allows an initial signed claim and keeps the callback on an owned stage save', async () => {
  const f = await fixture({ claimed: false });
  const gateway = f.gateway();
  const input = { executionId: f.executionId, ownership: f.ownership, stageId: 'stage' };
  const claim = () => gateway({ op: 'store.claimStageAttempt', grant: f.grant, args: [input] });
  expect(await claim()).toMatchObject({ ok: true });
  expect(
    await gateway({
      op: 'store.putStage',
      grant: f.grant,
      args: [{ ...input, stageInstanceId: f.instanceId, state: 'RUNNING' }],
    }),
  ).toMatchObject({ ok: true, result: { stageCallbackId: f.ownership.stageCallbackId } });
  expect(await claim()).toMatchObject({ ok: true });
});

it('keeps the controller attempt when a worker saves a stage after rewind', async () => {
  const f = await fixture({ claimed: false });
  const input = { executionId: f.executionId, stageInstanceId: f.instanceId, stageId: 'stage' };
  await platform.execution.putStage({ ...input, attempt: 2, state: 'PENDING' });
  await platform.execution.claimStageAttempt({
    executionId: f.executionId,
    ownership: f.ownership,
  });
  const gateway = f.gateway();
  const save = (fields) =>
    gateway({
      op: 'store.putStage',
      grant: f.grant,
      args: [{ ...input, state: 'RUNNING', ownership: f.ownership, ...fields }],
    });
  expect(await save({ attempt: 0 })).toMatchObject({ error: { code: 'CONDITION_FAILED' } });
  expect(await save({})).toMatchObject({ ok: true, result: { attempt: 2 } });
});

it('does not let a delayed worker reclaim the callback after a new claim wins the race', async () => {
  const f = await fixture();
  const claim = (gateway) =>
    gateway({
      op: 'store.claimStageAttempt',
      grant: f.grant,
      args: [{ executionId: f.executionId, ownership: f.ownership, stageId: 'stage' }],
    });
  expect(await claim(f.gateway())).toMatchObject({ ok: true });
  const gate = await platform.execution.createHumanTask({
    executionId: f.executionId,
    ownership: f.ownership,
    stageInstanceId: f.instanceId,
    kind: 'question',
  });
  const replacement = { ...f.ownership, stageCallbackId: 'callback-2' };
  const gateway = f.gateway({
    ...platform.execution,
    claimStageAttempt: async (input) => {
      await platform.execution.claimStageAttempt({
        executionId: f.executionId,
        ownership: replacement,
        ifStageCallbackId: f.ownership.stageCallbackId,
      });
      return platform.execution.claimStageAttempt(input);
    },
  });
  expect(await claim(gateway)).toMatchObject({ error: { code: 'CONDITION_FAILED' } });
  await expect(
    platform.execution.claimStageAttempt({
      executionId: f.executionId,
      ownership: { ...replacement, stageCallbackId: 'callback-3' },
      ifStageCallbackId: f.ownership.stageCallbackId,
    }),
  ).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
  expect(await platform.execution.getStage(f.executionId, f.instanceId)).toMatchObject({
    stageCallbackId: replacement.stageCallbackId,
    pendingHumanTaskId: gate.humanTaskId,
  });
  expect(
    await platform.execution.answerHumanTask({
      executionId: f.executionId,
      humanTaskId: gate.humanTaskId,
      status: 'answered',
      answer: 'late',
    }),
  ).toBeNull();
});
