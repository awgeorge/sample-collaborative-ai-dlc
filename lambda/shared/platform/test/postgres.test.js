import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPlatform } from '../index.js';
import { createDatabase, migrateDatabase } from '../postgres/database.js';
import { executionPlatform, requireCapabilities, AWS_LEGACY_BINDING } from '../contracts.js';

let pool;
let platform;
const binding = {
  provider: 'local',
  adapterVersion: 1,
  schemaVersion: 1,
  workflowHost: 'contract-test',
  workflowVersion: '1',
  runtimeProfile: 'no-inference',
};
beforeAll(async () => {
  pool = createDatabase({
    provider: 'local',
    connectionString: process.env.PLATFORM_TEST_DATABASE,
  });
  platform = await createPlatform({ provider: 'local', binding, pool });
});
afterAll(async () => {
  await pool?.end();
});
const run = async () => {
  const id = randomUUID();
  await platform.execution.createExecution({
    executionId: id,
    projectId: `space-${id}`,
    intentId: id,
    status: 'RUNNING',
    orchestratorRunId: 'run-1',
    workflowId: 'workflow',
    workflowVersion: 1,
    agentCli: 'copilot',
    gitProvider: 'github',
  });
  const ownership = {
    orchestratorRunId: 'run-1',
    stageInstanceId: 'stage-1',
    stageCallbackId: 'callback-1',
  };
  await platform.execution.claimStageAttempt({ executionId: id, ownership, stageId: 'plan' });
  await platform.execution.putStage({
    executionId: id,
    stageInstanceId: 'stage-1',
    stageId: 'plan',
    stageCallbackId: 'callback-1',
    state: 'RUNNING',
    ownership,
  });
  return { id, ownership };
};
const identity = () =>
  platform.identities.resolve({ issuer: 'https://test.invalid/tenant', subject: randomUUID() });

it('atomically creates a space and its owner while account retirement races admission', async () => {
  const owner = await identity(),
    admin = await identity(),
    projectId = randomUUID();
  const outcomes = await Promise.allSettled([
    platform.membership.createOwnedProject({
      projectId,
      userId: owner,
      name: 'Atomic admission',
      settings: { kind: 'v2' },
    }),
    platform.membership.beginUserDeletion({ userId: owner, actorId: admin }),
  ]);
  expect(outcomes.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
  const project = await platform.knowledge.getProject(projectId);
  if (project) {
    expect((await platform.membership.get(projectId, owner)).membershipRole).toBe('owner');
    expect(await platform.membership.getUserDeletion(owner)).toBeNull();
    expect(outcomes[1].reason.code).toBe('LAST_SPACE_OWNER');
  } else {
    expect(await platform.membership.get(projectId, owner)).toBeNull();
    expect((await platform.membership.getUserDeletion(owner)).state).toBe('checking');
    expect(outcomes[0].reason.code).toBe('CONDITION_FAILED');
  }
});

it('retains legacy AWS interpretation, rejects cross-host binding and refuses unimplemented capabilities', async () => {
  expect(executionPlatform({})).toEqual(AWS_LEGACY_BINDING);
  expect(() => executionPlatform({ platform: null })).toThrow();
  expect(() => requireCapabilities(platform, ['runtime.copilot-hosted'])).toThrow(
    /does not implement/,
  );
  const { id } = await run();
  const meta = await platform.execution.getExecution(id);
  expect(meta.platform).toEqual(binding);
  expect(meta.agentCli).toBe('copilot');
  expect(meta.gitProvider).toBe('github');
  await expect(
    platform.execution.updateExecution({
      executionId: id,
      platform: { ...binding, provider: 'azure' },
    }),
  ).rejects.toThrow(/Unsupported field/);
  await expect(
    platform.execution.createExecution({
      ...meta,
      executionId: randomUUID(),
      platform: { ...binding, workflowVersion: '2' },
    }),
  ).rejects.toThrow(/different platform/);
});

it('applies schema migration exactly once and rejects a changed migration checksum', async () => {
  const before = (await pool.query('SELECT version,checksum FROM aidlc_schema ORDER BY version'))
    .rows;
  await migrateDatabase(pool);
  expect(
    (await pool.query('SELECT version,checksum FROM aidlc_schema ORDER BY version')).rows,
  ).toEqual(before);
});

describe('atomic execution ownership', () => {
  it('rejects a retired worker, including when rewind races its write', async () => {
    const { id, ownership } = await run();
    const results = await Promise.allSettled([
      platform.execution.updateExecution({
        executionId: id,
        fromStatus: 'RUNNING',
        ifOrchestratorRunId: 'run-1',
        orchestratorRunId: 'run-2',
      }),
      platform.execution.updateStageState({
        executionId: id,
        stageInstanceId: 'stage-1',
        state: 'SUCCEEDED',
        ownership,
      }),
    ]);
    expect(results[0].status).toBe('fulfilled');
    await expect(
      platform.execution.updateStageState({
        executionId: id,
        stageInstanceId: 'stage-1',
        state: 'FAILED',
        ownership,
      }),
    ).rejects.toMatchObject({ name: 'ConditionalCheckFailedException' });
    const meta = await platform.execution.getExecution(id);
    expect(meta.orchestratorRunId).toBe('run-2');
  });
  it('fences callback attempts and cross-stage writes independently of run ownership', async () => {
    const { id, ownership } = await run();
    await expect(
      platform.execution.claimStageAttempt({
        executionId: id,
        ownership: { ...ownership, stageCallbackId: 'other' },
      }),
    ).rejects.toThrow();
    await expect(
      platform.execution.updateStageState({
        executionId: id,
        stageInstanceId: 'other-stage',
        state: 'RUNNING',
        ownership,
      }),
    ).rejects.toThrow(/scope/);
    await platform.execution.updateExecution({
      executionId: id,
      status: 'CANCELLED',
      ifOrchestratorRunId: 'run-1',
    });
    await expect(
      platform.execution.appendOutput({ executionId: id, ownership, content: 'late worker' }),
    ).rejects.toThrow();
  });
  it('parks gates atomically, accepts only one answer and durably queues its signal', async () => {
    const { id, ownership } = await run();
    const gate = await platform.execution.createHumanTask({
      executionId: id,
      stageInstanceId: 'stage-1',
      ownership,
      kind: 'question',
      prompt: 'Approve?',
    });
    expect((await platform.execution.getExecution(id)).status).toBe('WAITING');
    expect((await platform.execution.getStage(id, 'stage-1')).pendingHumanTaskId).toBe(
      gate.humanTaskId,
    );
    const answer = {
      executionId: id,
      humanTaskId: gate.humanTaskId,
      status: 'approved',
      answer: 'yes',
      answeredBy: 'user',
      ifOrchestratorRunId: 'run-1',
      ifStageCallbackId: 'callback-1',
      stageInstanceId: 'stage-1',
    };
    const results = await Promise.all([
      platform.execution.answerHumanTask(answer),
      platform.execution.answerHumanTask(answer),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    const { rows } = await pool.query('SELECT * FROM workflow_outbox WHERE execution_id=$1', [id]);
    expect(rows).toHaveLength(1);
    expect(rows[0].payload.humanTaskId).toBe(gate.humanTaskId);
    const batches = await Promise.all([
      platform.outbox.claim({ executionId: id }),
      platform.outbox.claim({ executionId: id }),
    ]);
    const signals = batches.flat().filter((signal) => signal.executionId === id);
    expect(signals).toHaveLength(1);
    await expect(platform.outbox.acknowledge({ ...signals[0], leaseId: 'old' })).rejects.toThrow(
      /lease/,
    );
    await platform.outbox.acknowledge(signals[0]);
  });
  it('reuses a controller gate after a lost checkpoint without overwriting the decision', async () => {
    const { id, ownership } = await run();
    const scope = {
      projectId: `space-${id}`,
      intentId: id,
      executionId: id,
      orchestratorRunId: ownership.orchestratorRunId,
      stageInstanceId: ownership.stageInstanceId,
      humanTaskId: 'validation-round-1',
    };
    const gate = {
      ...scope,
      attempt: 0,
      kind: 'validation',
      prompt: 'Approve?',
      options: ['approve', 'request-changes'],
    };
    const open = (overrides = {}) =>
      platform.controllerActivities.openEngineGate({ ...gate, ...overrides });
    expect(platform.execution.openEngineGate).toBeUndefined();
    for (const invalid of [{ status: 'approved' }, { answer: 'approve' }, { ownership }])
      await expect(open(invalid)).rejects.toMatchObject({ code: 'UNSUPPORTED_FIELD' });
    for (const invalid of [
      { intentId: 'other' },
      { projectId: 'other' },
      { orchestratorRunId: 'other' },
      { attempt: 1 },
    ])
      await expect(open(invalid)).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
    const opened = await Promise.all([open(), open()]);
    expect(opened).toEqual([
      { humanTaskId: scope.humanTaskId },
      { humanTaskId: scope.humanTaskId },
    ]);
    const meta = await platform.execution.getExecution(id);
    expect(meta).toMatchObject({ status: 'WAITING', pendingHumanTaskId: scope.humanTaskId });
    for (const conflict of [
      { prompt: 'Changed' },
      { options: ['approve'] },
      { humanTaskId: 'another' },
    ])
      await expect(open(conflict)).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
    const answer = await platform.execution.answerHumanTask({
      executionId: id,
      humanTaskId: scope.humanTaskId,
      status: 'approved',
      answer: 'approve',
      answeredBy: 'reviewer',
    });
    expect(await open()).toEqual(opened[0]);
    expect(await platform.execution.getExecution(id)).toEqual(meta);
    expect(await platform.execution.getHumanTask(id, scope.humanTaskId)).toEqual(answer);
    const result = await platform.controllerActivities.resumeHumanTask(scope);
    expect(result.gate).toMatchObject({ status: 'approved', answer: 'approve' });
    expect(await open()).toEqual(opened[0]);
    expect((await platform.execution.getExecution(id)).status).toBe('RUNNING');
    expect(await platform.execution.getHumanTask(id, scope.humanTaskId)).toEqual(result.gate);
  });
  it.each([false, true])(
    'retires a gate after the stage attempt changes (answered %s)',
    async (answered) => {
      const { id, ownership } = await run();
      const scope = {
        projectId: `space-${id}`,
        intentId: id,
        executionId: id,
        orchestratorRunId: ownership.orchestratorRunId,
        stageInstanceId: ownership.stageInstanceId,
        humanTaskId: 'validation',
      };
      const open = (attempt) =>
        platform.controllerActivities.openEngineGate({ ...scope, kind: 'validation', attempt });
      await open(0);
      const answer = {
        executionId: id,
        humanTaskId: scope.humanTaskId,
        status: 'approved',
        answer: 'approve',
      };
      if (answered) await platform.execution.answerHumanTask(answer);
      await platform.execution.putStage({
        executionId: id,
        stageInstanceId: ownership.stageInstanceId,
        stageId: 'plan',
        state: 'COMPLETED',
        attempt: 1,
      });
      for (const attempt of [0, 1])
        await expect(open(attempt)).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
      if (!answered)
        expect(
          await platform.execution.answerHumanTask({ ...answer, ifStageAttempt: 1 }),
        ).toBeNull();
      await expect(platform.controllerActivities.resumeHumanTask(scope)).rejects.toMatchObject({
        code: 'CONDITION_FAILED',
      });
      expect((await platform.execution.getExecution(id)).status).toBe('WAITING');
    },
  );
  it('commits just one linear wait when a worker and controller park concurrently', async () => {
    const { id, ownership } = await run();
    const worker = {
      executionId: id,
      ownership,
      stageInstanceId: ownership.stageInstanceId,
      humanTaskId: 'worker',
      kind: 'question',
    };
    const controller = {
      executionId: id,
      orchestratorRunId: ownership.orchestratorRunId,
      humanTaskId: 'controller',
      kind: 'validation',
    };
    const results = await Promise.allSettled(
      [worker, controller].map((task) => platform.execution.createHumanTask(task)),
    );
    const [winner] = results.filter((result) => result.status === 'fulfilled');
    expect(results.filter((result) => result.status === 'rejected')).toMatchObject([
      { reason: { code: 'CONDITION_FAILED' } },
    ]);
    const { humanTaskId } = winner.value;
    expect(await platform.execution.getExecution(id)).toMatchObject({
      status: 'WAITING',
      pendingHumanTaskId: humanTaskId,
    });
    const workerWon = humanTaskId === worker.humanTaskId;
    expect(
      await platform.execution.getHumanTask(
        id,
        workerWon ? controller.humanTaskId : worker.humanTaskId,
      ),
    ).toBeNull();
    expect((await platform.execution.getStage(id, ownership.stageInstanceId)).state).toBe(
      workerWon ? 'WAITING_FOR_HUMAN' : 'RUNNING',
    );
  });
  it('resumes the saved answer once even when delivery is early or repeated', async () => {
    const { id, ownership } = await run();
    const { humanTaskId } = await platform.execution.createHumanTask({
      executionId: id,
      stageInstanceId: ownership.stageInstanceId,
      ownership,
      kind: 'question',
    });
    const input = {
      projectId: `space-${id}`,
      intentId: id,
      executionId: id,
      humanTaskId,
      ...ownership,
    };
    const resume = (overrides = {}) =>
      platform.controllerActivities.resumeHumanTask({ ...input, ...overrides });
    expect(platform.execution.resumeHumanTask).toBeUndefined();
    expect(await resume()).toEqual({ pending: true });
    const answer = await platform.execution.answerHumanTask({
      executionId: id,
      humanTaskId,
      status: 'answered',
      answer: { answers: [{ freeText: 'Use the saved design' }] },
      answeredBy: 'reviewer',
    });
    await expect(resume({ answer: 'forged' })).rejects.toMatchObject({ code: 'UNSUPPORTED_FIELD' });
    await expect(resume({ orchestratorRunId: undefined })).rejects.toMatchObject({
      code: 'INVALID_IDENTIFIER',
    });
    for (const field of [
      'projectId',
      'intentId',
      'orchestratorRunId',
      'stageInstanceId',
      'stageCallbackId',
      'humanTaskId',
    ])
      await expect(resume({ [field]: 'other' })).rejects.toMatchObject({
        code: 'CONDITION_FAILED',
      });
    expect(await platform.execution.getExecution(id)).toMatchObject({
      status: 'WAITING',
      pendingHumanTaskId: humanTaskId,
    });
    const [first, retry] = await Promise.all([resume(), resume()]);
    expect(first).toEqual({ gate: { ...answer, callbackConsumedAt: expect.any(String) } });
    expect(retry).toEqual(first);
    const meta = await platform.execution.getExecution(id);
    expect(meta).toMatchObject({
      status: 'RUNNING',
      pendingHumanTaskId: null,
      resumeRequired: null,
    });
    expect(await platform.execution.getStage(id, ownership.stageInstanceId)).toMatchObject({
      state: 'WAITING_FOR_HUMAN',
      pendingHumanTaskId: humanTaskId,
    });
    expect(await resume()).toEqual(first);
    expect(await platform.execution.getExecution(id)).toEqual(meta);
    const next = await platform.execution.createHumanTask({
      executionId: id,
      orchestratorRunId: 'run-1',
      kind: 'approval',
    });
    await expect(resume()).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
    expect(await platform.execution.getExecution(id)).toMatchObject({
      status: 'WAITING',
      pendingHumanTaskId: next.humanTaskId,
    });
  });
  it.each(['run', 'callback', 'cancellation'])(
    'retires a committed answer after %s changes',
    async (change) => {
      const { id, ownership } = await run();
      const { humanTaskId } = await platform.execution.createHumanTask({
        executionId: id,
        stageInstanceId: ownership.stageInstanceId,
        ownership,
        kind: 'question',
      });
      const answer = await platform.execution.answerHumanTask({
        executionId: id,
        humanTaskId,
        status: 'answered',
        answer: 'confirmed',
      });
      if (change === 'callback')
        await platform.execution.claimStageAttempt({
          executionId: id,
          ownership: { ...ownership, stageCallbackId: 'replacement' },
        });
      else
        await platform.execution.updateExecution({
          executionId: id,
          ...(change === 'run' ? { orchestratorRunId: 'replacement' } : { status: 'CANCELLED' }),
        });
      const meta = await platform.execution.getExecution(id);
      await expect(
        platform.controllerActivities.resumeHumanTask({
          projectId: `space-${id}`,
          intentId: id,
          executionId: id,
          humanTaskId,
          ...ownership,
        }),
      ).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
      expect(await platform.execution.getExecution(id)).toEqual(meta);
      expect(await platform.execution.getHumanTask(id, humanTaskId)).toEqual(answer);
    },
  );
  it.each(['question', 'approval'])(
    'resumes a lane %s without clearing another wait',
    async (kind) => {
      const { id, ownership } = await run();
      const scope = { executionId: id, orchestratorRunId: 'run-1' };
      const controller = await platform.execution.createHumanTask({ ...scope, kind: 'validation' });
      const stage = { stageInstanceId: ownership.stageInstanceId, unitSlug: 'lane-a' };
      const { humanTaskId } = await platform.execution.createHumanTask({
        executionId: id,
        ...stage,
        kind,
        ...(kind === 'question' ? { ownership } : { orchestratorRunId: 'run-1', laneGate: true }),
      });
      await platform.execution.answerHumanTask({
        executionId: id,
        humanTaskId,
        status: 'rejected',
        answer: 'revise',
      });
      const input = {
        projectId: `space-${id}`,
        intentId: id,
        ...scope,
        humanTaskId,
        ...stage,
        ...(kind === 'question' ? { stageCallbackId: ownership.stageCallbackId } : {}),
      };
      const before = await platform.execution.getExecution(id);
      expect(before.pendingHumanTaskId).toBe(controller.humanTaskId);
      await expect(
        platform.controllerActivities.resumeHumanTask({ ...input, unitSlug: 'lane-b' }),
      ).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
      const result = await platform.controllerActivities.resumeHumanTask(input);
      expect(result.gate).toMatchObject({ humanTaskId, answer: 'revise', status: 'rejected' });
      expect(await platform.controllerActivities.resumeHumanTask(input)).toEqual(result);
      expect(await platform.execution.getExecution(id)).toEqual(before);
    },
  );
  it.each(['run', 'callback', 'question'])(
    'cannot redirect an older answer to a replacement %s',
    async (replacement) => {
      const { id, ownership } = await run();
      const question = {
        executionId: id,
        stageInstanceId: ownership.stageInstanceId,
        ownership,
        kind: 'question',
      };
      const { humanTaskId } = await platform.execution.createHumanTask(question);
      const answer = { executionId: id, humanTaskId, status: 'answered', answer: 'late' };
      const conditions = { ifOrchestratorRunId: 'run-1', ifStageCallbackId: 'callback-1' };
      if (replacement === 'run') {
        conditions.ifOrchestratorRunId = 'run-2';
        await platform.execution.updateExecution({
          executionId: id,
          status: 'RUNNING',
          orchestratorRunId: 'run-2',
        });
      } else if (replacement === 'callback') {
        conditions.ifStageCallbackId = 'callback-2';
        await platform.execution.claimStageAttempt({
          executionId: id,
          ownership: { ...ownership, stageCallbackId: 'callback-2' },
        });
      } else {
        await platform.execution.updateStageState({
          executionId: id,
          stageInstanceId: ownership.stageInstanceId,
          state: 'WAITING_FOR_HUMAN',
          pendingHumanTaskId: 'new-question',
        });
      }
      for (const expected of [conditions, {}, { ifOrchestratorRunId: '', ifStageCallbackId: '' }])
        expect(await platform.execution.answerHumanTask({ ...answer, ...expected })).toBeNull();
      expect((await platform.execution.getHumanTask(id, humanTaskId)).status).toBe('pending');
      const signals = await pool.query('SELECT id FROM workflow_outbox WHERE execution_id=$1', [
        id,
      ]);
      expect(signals.rows).toHaveLength(0);
    },
  );
  it('keeps parallel gate ownership independent and rejects stale answers after cancel', async () => {
    const { id, ownership } = await run();
    const gate = await platform.execution.createHumanTask({
      executionId: id,
      stageInstanceId: 'stage-1',
      unitSlug: 'lane-a',
      ownership,
      kind: 'question',
    });
    expect((await platform.execution.getExecution(id)).status).toBe('RUNNING');
    await platform.execution.updateExecution({
      executionId: id,
      status: 'CANCELLED',
      ifOrchestratorRunId: 'run-1',
    });
    expect(
      await platform.execution.answerHumanTask({
        executionId: id,
        humanTaskId: gate.humanTaskId,
        status: 'approved',
        answer: 'late',
      }),
    ).toBeNull();
    expect((await platform.execution.getHumanTask(id, gate.humanTaskId)).status).toBe('pending');
  });
  it('preserves every concurrently appended output and its inventory references', async () => {
    const { id, ownership } = await run();
    await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        platform.execution.appendOutput({
          executionId: id,
          ownership,
          stageInstanceId: 'stage-1',
          content: `output-${i}`,
        }),
      ),
    );
    const outputs = await platform.execution.getOutputs(id);
    expect(outputs.map((row) => row.seq)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    expect(await platform.execution.getOutputs(id, { afterSeq: 18 })).toHaveLength(2);
    const records = await platform.execution.getExecutionRecords(id, { includeOutputs: false });
    expect(records.outputs).toEqual([]);
    expect(records.stages).toHaveLength(1);
    expect(
      (
        await pool.query('SELECT count(*) FROM auth_inventory_references WHERE execution_id=$1', [
          id,
        ])
      ).rows[0].count,
    ).toBe('1');
  });
});

describe('membership and identity', () => {
  const space = async () => {
    const [owner, member] = await Promise.all([identity(), identity()]);
    const spaceId = randomUUID();
    const first = await platform.membership.change({
      spaceId,
      userId: owner,
      actorId: owner,
      role: 'owner',
      action: 'space-created',
    });
    const second = await platform.membership.change({
      spaceId,
      userId: member,
      actorId: owner,
      role: 'owner',
      action: 'member-added',
    });
    return { spaceId, owner, member, first, second };
  };
  it('maps issuer and subject rather than email or an unvalidated display name', async () => {
    const subject = randomUUID();
    const input = { issuer: 'https://issuer-one.invalid', subject };
    const ids = await Promise.all(
      Array.from({ length: 6 }, () => platform.identities.resolve(input)),
    );
    expect(new Set(ids).size).toBe(1);
    expect(
      await platform.identities.resolve({ ...input, issuer: 'https://issuer-two.invalid' }),
    ).not.toBe(ids[0]);
  });
  it('prevents two concurrent owner removals from orphaning a space and audits only committed changes', async () => {
    const { spaceId, owner, member, first, second } = await space();
    const results = await Promise.allSettled([
      platform.membership.change({
        spaceId,
        userId: owner,
        actorId: owner,
        before: first,
        role: null,
        action: 'member-removed',
      }),
      platform.membership.change({
        spaceId,
        userId: member,
        actorId: member,
        before: second,
        role: null,
        action: 'member-removed',
      }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect((await platform.membership.listOwners(spaceId)).items).toHaveLength(1);
    expect((await platform.membership.listHistory(spaceId)).items).toHaveLength(3);
  });
  it('rolls back the membership mutation when its audit cannot be committed', async () => {
    const { spaceId, owner, member, second, first } = await space();
    await expect(
      platform.membership.change({
        spaceId,
        userId: member,
        actorId: owner,
        before: second,
        role: 'viewer',
        action: 'role-changed',
        changeId: first.revision,
      }),
    ).rejects.toMatchObject({ code: '23505' });
    expect((await platform.membership.get(spaceId, member)).membershipRole).toBe('owner');
  });
  it('fences actor permissions and deleting users in the same mutation', async () => {
    const { spaceId, owner, member, second } = await space();
    const viewer = await platform.membership.change({
      spaceId,
      userId: member,
      actorId: owner,
      before: second,
      role: 'viewer',
      action: 'role-changed',
    });
    await expect(
      platform.membership.change({
        spaceId,
        userId: member,
        actorId: member,
        before: viewer,
        role: 'owner',
        action: 'role-changed',
      }),
    ).rejects.toMatchObject({ statusCode: 403 });
    await platform.membership.beginUserDeletion({ userId: member, actorId: owner });
    await expect(
      platform.membership.change({
        spaceId,
        userId: member,
        actorId: owner,
        before: viewer,
        role: 'member',
        action: 'role-changed',
      }),
    ).rejects.toThrow();
  });
});

it('keeps artifact scope, immutable versions, authored edges and bounded cyclic traversal', async () => {
  const scope = { projectId: randomUUID(), intentId: randomUUID() };
  await platform.knowledge.createProject({ projectId: scope.projectId, name: 'Contract project' });
  await platform.knowledge.ensureIntent({ ...scope, title: 'Contract intent' });
  const otherProject = randomUUID();
  await platform.knowledge.createProject({ projectId: otherProject, name: 'Other project' });
  await expect(
    platform.knowledge.ensureIntent({ projectId: otherProject, intentId: scope.intentId }),
  ).rejects.toMatchObject({ statusCode: 409 });
  const artifact = await platform.knowledge.createArtifact(scope, {
    id: 'a',
    title: 'Plan',
    artifactType: 'plan',
    content: '# Original\n',
    provenance: { stageInstanceId: 'plan' },
  });
  const updated = await platform.knowledge.updateArtifact(scope, {
    artifactId: 'a',
    expectedRevision: 1,
    expectedHash: artifact.contentHash,
    content: '# Revised\n',
    editedBy: 'user',
  });
  expect(updated.revision).toBe(2);
  expect(
    (await platform.knowledge.getArtifactContent(scope, { artifactId: 'a', revision: 1 })).content,
  ).toBe('# Original\n');
  await expect(
    platform.knowledge.updateArtifact(scope, {
      artifactId: 'a',
      expectedRevision: 1,
      expectedHash: artifact.contentHash,
      content: 'overwrite',
      editedBy: 'late',
    }),
  ).rejects.toThrow(/changed/);
  expect(
    await platform.knowledge.getArtifactContent(
      { ...scope, intentId: 'another' },
      { artifactId: 'a' },
    ),
  ).toBeNull();
  const derived = await platform.knowledge.createArtifact(scope, {
    id: 'b',
    title: 'Derived',
    artifactType: 'plan',
    content: 'body',
    provenance: { stageInstanceId: 'derive' },
  });
  await platform.knowledge.linkArtifacts(scope, {
    sourceId: 'b',
    targetId: 'a',
    relation: 'DERIVED_FROM',
    provenance: { actor: 'engine' },
  });
  await platform.knowledge.linkArtifacts(scope, {
    sourceId: 'a',
    targetId: 'b',
    relation: 'DERIVED_FROM',
    provenance: { actor: 'engine' },
  });
  expect(await platform.knowledge.fetchDownstreamClosure(scope, { artifactId: 'a' })).toEqual([
    {
      id: derived.logicalKey,
      title: 'Derived',
      artifactType: 'plan',
      staleSince: null,
      depth: 1,
      via: ['DERIVED_FROM'],
    },
  ]);
  const citation = await platform.knowledge.createArtifact(scope, {
    id: 'c',
    title: 'Citation',
    artifactType: 'plan',
    content: 'body',
    provenance: { stageInstanceId: 'cite' },
  });
  await platform.knowledge.linkArtifacts(scope, {
    sourceId: 'c',
    targetId: 'b',
    relation: 'CITES',
    provenance: { actor: 'engine' },
  });
  expect(
    (await platform.knowledge.fetchDownstreamClosure(scope, { artifactId: 'a' }))[1],
  ).toMatchObject({ id: citation.logicalKey, depth: 2, via: ['CITES'] });
  await expect(
    platform.knowledge.fetchDownstreamClosure(scope, { artifactId: 'a', maxNodes: 1 }),
  ).rejects.toMatchObject({ statusCode: 413 });
  await expect(
    platform.knowledge.fetchDownstreamClosure(scope, { artifactId: 'a', maxDepth: 1 }),
  ).rejects.toMatchObject({ statusCode: 413 });
  expect((await platform.knowledge.getIntentGraph(scope)).edges).toHaveLength(3);
});

it('keeps catalog publication immutable', async () => {
  const key = { tenantId: 'contract', blockId: randomUUID(), version: '1' };
  await platform.catalog.putVersion({ ...key, content: { body: 'original' } });
  await platform.catalog.putVersion({ ...key, content: { body: 'original' } });
  await expect(
    platform.catalog.putVersion({ ...key, content: { body: 'changed' } }),
  ).rejects.toThrow(/immutable/);
  expect(await platform.catalog.getVersion(key)).toEqual({ body: 'original' });
});

describe('parallel batch review', () => {
  async function prepare() {
    const id = randomUUID();
    const scope = {
      projectId: 'project-' + id,
      executionId: id,
      intentId: id,
      orchestratorRunId: 'run-1',
    };
    const repos = ['first', 'second'];
    const units = [{ slug: 'api' }, { slug: 'ui' }, { slug: 'delivery', dependsOn: ['ui'] }];
    const batches = [['api', 'ui'], ['delivery']];
    await platform.execution.createExecution({
      ...scope,
      status: 'RUNNING',
      repos,
      constructionAutonomyMode: 'gated',
    });
    const unitPlan = await platform.execution.putUnitPlan({ executionId: id, units, batches });
    await platform.execution.syncUnitRows({
      executionId: id,
      units,
      batches,
      sectionIndexes: [0, 1],
    });
    const merge = (slug, repositories = repos) =>
      platform.execution.updateUnitState({
        executionId: id,
        sectionIndex: 0,
        slug,
        state: 'MERGED',
        fields: { integrationResults: repositories.map((repo) => ({ repo, merged: true })) },
      });
    await merge('api');
    const gate = { ...scope, humanTaskId: randomUUID(), sectionIndex: 0 };
    const open = (batch = {}) =>
      platform.controllerActivities.openEngineGate({
        ...gate,
        kind: 'approval',
        batch: { unitPlan, batchIndex: 0, ...batch },
      });
    const answer = (choice) =>
      platform.execution.answerHumanTask({
        executionId: id,
        humanTaskId: gate.humanTaskId,
        answeredBy: 'reviewer',
        status: 'answered',
        answer: choice,
      });
    const resume = (fields = {}) =>
      platform.controllerActivities.resumeHumanTask({ ...gate, ...fields });
    return { gate, id, merge, unitPlan, open, answer, resume };
  }

  const sectionStages = [{ parallelSection: 0, policy: { skeleton: 'on' } }];
  const openSkeleton = (f, fields = {}, unitSlug = 'api') =>
    platform.controllerActivities.openEngineGate({
      ...f.gate,
      kind: 'approval',
      unitSlug,
      skeleton: { unitPlan: f.unitPlan, sectionStages, ...fields },
    });

  it('reviews the merged walking skeleton alone and consumes the exact section once', async () => {
    const f = await prepare();
    await f.merge('api', ['first']);
    await expect(openSkeleton(f)).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
    await f.merge('api');
    await expect(openSkeleton(f, {}, 'ui')).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
    for (const stages of [
      [],
      [{ parallelSection: 1 }],
      [{ parallelSection: 0, policy: { skeleton: 'off' } }],
    ])
      await expect(openSkeleton(f, { sectionStages: stages })).rejects.toMatchObject({
        code: 'CONDITION_FAILED',
      });
    await Promise.all([openSkeleton(f), openSkeleton(f)]);
    expect(await platform.execution.getExecution(f.id)).toMatchObject({
      status: 'WAITING',
      pendingHumanTaskId: f.gate.humanTaskId,
    });
    expect(await f.answer('accept-as-is')).toBeNull();
    await f.merge('ui');
    expect(await f.answer('approve')).toBeTruthy();
    await expect(f.resume()).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
    await expect(f.resume({ unitSlug: 'api', sectionIndex: 1 })).rejects.toMatchObject({
      code: 'CONDITION_FAILED',
    });
    await Promise.all([f.resume({ unitSlug: 'api' }), f.resume({ unitSlug: 'api' })]);
    expect(await platform.execution.listEvents(f.id)).toMatchObject([
      {
        eventType: 'v2.units.skeleton_approved',
        unitSlug: 'api',
        sectionIndex: 0,
        detail: { choice: 'approve', decidedBy: 'reviewer' },
      },
    ]);
    expect(await openSkeleton(f)).toEqual({ humanTaskId: f.gate.humanTaskId });
    await expect(openSkeleton(f, { revision: 1 })).rejects.toMatchObject({
      code: 'CONDITION_FAILED',
    });
    expect(await platform.execution.listReceipts(f.id)).toEqual([]);
  });

  it('rechecks the solo integration on resume even at the revision limit', async () => {
    const f = await prepare();
    await openSkeleton(f, { revision: 3 });
    expect(await f.answer('accept-as-is')).toBeTruthy();
    await f.merge('api', ['first']);
    await expect(f.resume({ unitSlug: 'api' })).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
    expect(await platform.execution.listEvents(f.id)).toEqual([]);
  });

  it('keeps a requested skeleton revision distinct from approval', async () => {
    const f = await prepare();
    await openSkeleton(f);
    await f.answer({ decision: 'request-changes', feedback: 'Revise the design' });
    await f.resume({ unitSlug: 'api' });
    expect(await platform.execution.listEvents(f.id)).toMatchObject([
      { eventType: 'v2.units.skeleton_revision_requested' },
    ]);
  });

  it('checks both repositories for every lane in the current wave and consumes one decision', async () => {
    const f = await prepare();
    await expect(f.open()).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
    await f.merge('ui', ['first']);
    await expect(f.open()).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
    await f.merge('ui');
    await Promise.all([f.open(), f.open()]);
    expect(await f.answer('accept-as-is')).toBeNull();
    const results = await Promise.all([f.answer('approve'), f.answer('approve')]);
    expect(results.filter(Boolean)).toHaveLength(1);
    await expect(f.resume({ sectionIndex: 1 })).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
    await Promise.all([f.resume(), f.resume()]);
    expect(await platform.execution.listEvents(f.id)).toMatchObject([
      {
        eventType: 'v2.units.batch_approved',
        sectionIndex: 0,
        detail: { choice: 'approve', unitSlugs: ['api', 'ui'], decidedBy: 'reviewer' },
      },
    ]);
    expect(await platform.execution.getExecution(f.id)).toMatchObject({
      status: 'RUNNING',
      pendingHumanTaskId: null,
    });
    expect((await platform.execution.getUnit(f.id, 0, 'delivery')).state).toBe('PENDING');
    expect(await platform.outbox.claim({ executionId: f.id })).toHaveLength(1);
    expect(await f.open()).toEqual({ humanTaskId: f.gate.humanTaskId });
    await expect(f.open({ revision: 3 })).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
  });

  it('refuses stale approval while permitting a revision after a plan change', async () => {
    const f = await prepare();
    await f.merge('ui');
    await f.open();
    await platform.execution.putUnitPlan({
      executionId: f.id,
      units: f.unitPlan.units,
      batches: [['api'], ['ui', 'delivery']],
    });
    expect(await f.answer('approve')).toBeNull();
    await f.answer('request-changes');
    await f.resume();
    expect(await platform.execution.listEvents(f.id)).toMatchObject([
      { eventType: 'v2.units.batch_revision_requested' },
    ]);
  });

  it('rechecks integration after a late accept-as-is decision before resuming', async () => {
    const f = await prepare();
    await f.merge('ui');
    await f.open({ revision: 3 });
    expect(await f.answer('accept-as-is')).toBeTruthy();
    await f.merge('api', ['first']);
    await expect(f.resume()).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
    expect((await platform.execution.getExecution(f.id)).status).toBe('WAITING');
    expect(await platform.execution.listEvents(f.id)).toEqual([]);
  });
});

it.each(['PLANNING', 'AWAITING_APPROVAL', 'APPLYING'])(
  'holds gate answers and restart during a %s Quorum edit',
  async (state) => {
    const { id } = await run();
    const task = {
      executionId: id,
      intentId: id,
      projectId: 'space-' + id,
      humanTaskId: 'review',
      orchestratorRunId: 'run-1',
    };
    await platform.controllerActivities.openEngineGate({ ...task, kind: 'approval' });
    const setEdit = async (value) =>
      pool.query(
        "INSERT INTO process_records(execution_id,record_key,data) VALUES($1,'QEDIT#active',$2) ON CONFLICT(execution_id,record_key) DO UPDATE SET data=EXCLUDED.data",
        [id, { state: value }],
      );
    const answer = () =>
      platform.execution.answerHumanTask({
        executionId: id,
        humanTaskId: 'review',
        status: 'answered',
        answer: 'approve',
        answeredBy: 'reviewer',
      });
    await setEdit(state);
    const expected = { code: 'quorum_edit_active' };
    await expect(answer()).rejects.toMatchObject(expected);
    await expect(
      platform.execution.updateExecution({ executionId: id, status: 'RUNNING' }),
    ).rejects.toMatchObject(expected);
    expect(await platform.outbox.claim({ executionId: id })).toHaveLength(0);
    await setEdit('REJECTED');
    await answer();
    await setEdit(state);
    await expect(platform.controllerActivities.resumeHumanTask(task)).rejects.toMatchObject(
      expected,
    );
    expect((await platform.execution.getExecution(id)).status).toBe('WAITING');
    await setEdit('CANCELLED');
    expect((await platform.controllerActivities.resumeHumanTask(task)).gate.answer).toBe('approve');
  },
);
