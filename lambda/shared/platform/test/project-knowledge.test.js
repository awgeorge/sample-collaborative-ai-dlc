import { randomUUID } from 'node:crypto';
import { deliverWorkflowSignals } from '../workflow-signals.js';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createDatabase } from '../postgres/database.js';
import { createPostgresPlatform } from '../postgres/index.js';
import { createPostgresProjectKnowledge } from '../postgres/project-knowledge.js';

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
const setup = async (projectId = randomUUID()) => {
  const scope = { projectId, intentId: randomUUID() };
  if (!(await platform.knowledge.getProject(projectId)))
    await platform.knowledge.createProject({ projectId, name: 'Corpus contracts' });
  await platform.knowledge.ensureIntent({ ...scope, title: 'Source intent' });
  await platform.execution.createExecution({
    ...scope,
    executionId: scope.intentId,
    status: 'RUNNING',
    orchestratorRunId: 'run-1',
  });
  return scope;
};
const owner = { ifOrchestratorRunId: 'run-1' };
const versions = async (scope, kind = 'TeamKnowledge') =>
  (
    await pool.query(
      `SELECT data FROM project_knowledge_versions WHERE project_id=$1 AND kind=$2
     ORDER BY record_id,revision`,
      [scope.projectId, kind],
    )
  ).rows.map((row) => row.data);

it('keeps canonical project corpora separate by project/kind and includes shared agent knowledge across intents', async () => {
  const first = await setup();
  const second = await setup();
  const otherIntent = await setup(first.projectId);
  for (const scope of [first, second])
    await platform.knowledge.recordTeamKnowledge(
      scope,
      {
        id: 'shared',
        content: scope.projectId,
      },
      owner,
    );
  await platform.knowledge.recordTeamKnowledge(
    first,
    {
      id: 'backend',
      content: 'Use transactions',
      agentRef: 'backend',
    },
    owner,
  );
  await platform.knowledge.recordTeamKnowledge(
    first,
    {
      id: 'frontend',
      content: 'Preserve keyboard access',
      agentRef: 'frontend',
    },
    owner,
  );
  await platform.knowledge.recordLearningRule(
    first,
    {
      id: 'shared',
      content: 'Keep ownership checks atomic',
      layer: 'team-learnings',
    },
    owner,
  );
  const rows = await platform.knowledge.getTeamKnowledge(otherIntent, { agentRef: 'backend' });
  expect(rows.map((row) => row.id).toSorted()).toEqual(['backend', 'shared']);
  expect(rows.find((row) => row.id === 'shared').content).toBe(first.projectId);
  expect((await platform.knowledge.getLearningRules(otherIntent))[0]).toMatchObject({
    id: 'shared',
    layer: 'team-learnings',
    pairing: 'feedforward-only',
    created_by_intent_id: first.intentId,
    created_by_execution_id: first.intentId,
  });
  expect(await platform.knowledge.getLearningRules(second)).toEqual([]);
  const graph = await platform.knowledge.getKnowledgeGraph(otherIntent);
  const corpus = graph.nodes.filter((node) =>
    ['TeamKnowledge', 'LearningRule'].includes(node.type),
  );
  expect(corpus).toHaveLength(4);
  expect(new Set(corpus.map((node) => node.id)).size).toBe(4);
  for (const node of corpus) {
    expect(node.createdByIntentId).toBe(first.intentId);
    expect(graph.edges).toContainEqual({
      source: node.id,
      target: otherIntent.intentId,
      label: 'INFORMS',
    });
  }
});

it('stamps trusted provenance, deduplicates retries, and preserves every changed canonical revision', async () => {
  const scope = await setup();
  const input = {
    id: 'guidance',
    title: 'Original',
    content: 'Canonical first revision',
    props: {
      project_id: 'foreign-project',
      created_by_intent_id: 'foreign-intent',
      created_by_execution_id: 'foreign-run',
      created_at: 'spoofed',
      edited_by: 'forged-human',
      verified_by: 'forged-reviewer',
      custom: ['preserved', 'metadata'],
    },
  };
  const [first, retry] = await Promise.all([
    platform.knowledge.recordTeamKnowledge(scope, input, { ...owner, expectedRevision: 0 }),
    platform.knowledge.recordTeamKnowledge(scope, input, { ...owner, expectedRevision: 0 }),
  ]);
  expect(first).toEqual(retry);
  expect(first).not.toHaveProperty('content');
  const row = (await platform.knowledge.getTeamKnowledge(scope))[0];
  expect(row).toMatchObject({
    project_id: scope.projectId,
    created_by_intent_id: scope.intentId,
    created_by_execution_id: scope.intentId,
    revision: 1,
    custom: '["preserved","metadata"]',
  });
  expect(row).not.toHaveProperty('verified_by');
  expect(row).not.toHaveProperty('edited_by');
  expect(row.created_at).not.toBe('spoofed');
  expect(await versions(scope)).toHaveLength(1);
  await platform.knowledge.recordTeamKnowledge(
    scope,
    {
      id: input.id,
      title: 'Revised',
      content: 'Canonical second revision',
    },
    { ...owner, expectedRevision: 1 },
  );
  expect((await versions(scope)).map((version) => version.content)).toEqual([
    'Canonical first revision',
    'Canonical second revision',
  ]);
  expect((await platform.knowledge.getTeamKnowledge(scope))[0]).toMatchObject({
    revision: 2,
    custom: '["preserved","metadata"]',
  });
});

const interceptKnowledgeQuery = (beforeQuery) =>
  createPostgresProjectKnowledge(
    {
      connect: async () => {
        const client = await pool.connect();
        return {
          query: async (sql, params) => {
            await beforeQuery(sql);
            return client.query(sql, params);
          },
          release: (discard) => client.release(discard),
        };
      },
    },
    { binding: platform.binding },
  );

it('checks current run and stage attempts inside writes, including a rewind race', async () => {
  const scope = { ...(await setup()), stageInstanceId: 'stage' };
  const ownership = {
    stageInstanceId: 'stage',
    stageCallbackId: 'attempt-1',
    orchestratorRunId: 'run-1',
  };
  await platform.execution.claimStageAttempt({ executionId: scope.intentId, ownership });
  await platform.knowledge.recordTeamKnowledge(
    scope,
    { id: 'fenced', content: 'Current' },
    { ownership },
  );
  await platform.execution.claimStageAttempt({
    executionId: scope.intentId,
    ownership: { ...ownership, stageCallbackId: 'attempt-2' },
  });
  await expect(
    platform.knowledge.recordTeamKnowledge(
      scope,
      {
        id: 'fenced',
        content: 'Stale attempt',
      },
      { ownership },
    ),
  ).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
  const blocker = await pool.connect();
  const { promise: attempted, resolve } = Promise.withResolvers();
  const repository = interceptKnowledgeQuery((sql) => {
    if (sql.startsWith('SELECT data FROM executions')) resolve();
  });
  try {
    await blocker.query('BEGIN');
    await blocker.query('SELECT 1 FROM executions WHERE execution_id=$1 FOR UPDATE', [
      scope.intentId,
    ]);
    const pending = expect(
      repository.recordTeamKnowledge(
        scope,
        {
          id: 'fenced',
          content: 'Stale run',
        },
        { ownership: { ...ownership, stageCallbackId: 'attempt-2' } },
      ),
    ).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
    await attempted;
    await blocker.query(
      `UPDATE executions SET data=data || '{"orchestratorRunId":"run-2"}'::jsonb WHERE execution_id=$1`,
      [scope.intentId],
    );
    await blocker.query('COMMIT');
    await pending;
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
  }
  expect((await platform.knowledge.getTeamKnowledge(scope))[0].content).toBe('Current');
  expect(await versions(scope)).toHaveLength(1);
  await expect(
    platform.knowledge.recordLearningRule(scope, {
      id: 'rule',
      content: 'No unowned writes',
    }),
  ).rejects.toMatchObject({ code: 'INVALID_IDENTIFIER' });
});

it('rejects revision races and rolls back a head when its immutable history cannot commit', async () => {
  const scope = await setup();
  await platform.knowledge.recordTeamKnowledge(scope, { id: 'race', content: 'Original' }, owner);
  const results = await Promise.allSettled(
    ['first', 'second'].map((content) =>
      platform.knowledge.recordTeamKnowledge(
        scope,
        { id: 'race', content },
        {
          ...owner,
          expectedRevision: 1,
        },
      ),
    ),
  );
  expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
  expect(results.find((result) => result.status === 'rejected').reason.code).toBe(
    'CONDITION_FAILED',
  );
  const before = await platform.knowledge.getTeamKnowledge(scope);
  const faulty = interceptKnowledgeQuery((sql) => {
    if (sql.includes('INSERT INTO project_knowledge_versions'))
      throw new Error('Injected history failure');
  });
  await expect(
    faulty.recordTeamKnowledge(
      scope,
      {
        id: 'race',
        content: 'Must not commit',
      },
      owner,
    ),
  ).rejects.toThrow('Injected history failure');
  expect(await platform.knowledge.getTeamKnowledge(scope)).toEqual(before);
  expect(await versions(scope)).toHaveLength(2);
});

it('refuses foreign ownership, platform mismatches, invalid layers and exact byte-limit overflow', async () => {
  const scope = await setup();
  const foreign = await setup();
  await expect(
    platform.knowledge.recordLearningRule(
      {
        ...scope,
        projectId: foreign.projectId,
      },
      { id: 'r', content: 'Foreign' },
      owner,
    ),
  ).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
  const changedPlatform = createPostgresProjectKnowledge(pool, {
    binding: { ...platform.binding, workflowVersion: 'different' },
  });
  await expect(
    changedPlatform.recordLearningRule(
      scope,
      {
        id: 'r',
        content: 'Wrong host',
      },
      owner,
    ),
  ).rejects.toMatchObject({ code: 'EXECUTION_PLATFORM_MISMATCH' });
  await expect(
    platform.knowledge.recordLearningRule(
      scope,
      {
        id: 'r',
        content: 'Invalid',
        layer: 'organization',
      },
      owner,
    ),
  ).rejects.toMatchObject({ code: 'INVALID_LEARNING_LAYER' });
  const content = '\u00e9'.repeat(32768);
  await platform.knowledge.recordLearningRule(scope, { id: 'limit', content }, owner);
  await expect(
    platform.knowledge.recordLearningRule(
      scope,
      {
        id: 'overflow',
        content: `${content}a`,
      },
      owner,
    ),
  ).rejects.toMatchObject({ code: 'INVALID_KNOWLEDGE_TEXT' });
  expect((await platform.knowledge.getLearningRules(scope))[0].content).toBe(content);
  await platform.execution.updateExecution({ executionId: scope.intentId, status: 'CANCELLED' });
  await expect(
    platform.knowledge.recordLearningRule(
      scope,
      {
        id: 'cancelled',
        content: 'Late',
      },
      owner,
    ),
  ).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
});

it('refuses oversized stored corpora instead of returning a truncated successful graph', async () => {
  const scope = await setup();
  await pool.query(
    `INSERT INTO project_knowledge(project_id,kind,record_id,revision,digest,request_hash,data)
     SELECT $1,'TeamKnowledge',n::text,1,repeat('0',64),repeat('0',64),
       jsonb_build_object('id',n::text,'label','TeamKnowledge','content','fixture')
     FROM generate_series(1,5001) n`,
    [scope.projectId],
  );
  await expect(platform.knowledge.getTeamKnowledge(scope)).rejects.toMatchObject({
    code: 'KNOWLEDGE_RESULT_LIMIT',
  });
  await expect(platform.knowledge.getKnowledgeGraph(scope)).rejects.toMatchObject({
    code: 'KNOWLEDGE_RESULT_LIMIT',
  });
});

const approval = async ({ projectId, gate = {}, answer = {}, receipt = {} } = {}) => {
  const scope = await setup(projectId);
  const input = {
    ...scope,
    executionId: scope.intentId,
    stageInstanceId: 'design-1',
    orchestratorRunId: 'run-1',
    attempt: 2,
    humanTaskId: randomUUID(),
  };
  const { executionId, stageInstanceId, attempt, humanTaskId, orchestratorRunId } = input;
  await platform.execution.putStage({
    executionId,
    stageInstanceId,
    stageId: 'design',
    attempt,
    unitSlug: gate.unitSlug,
    state: 'COMPLETED',
  });
  await platform.controllerActivities.openEngineGate({
    ...input,
    kind: 'validation',
    learningsRitual: true,
    options: ['approve', 'request-changes'],
    ...gate,
  });
  await platform.execution.answerHumanTask({
    executionId,
    humanTaskId,
    status: 'answered',
    answer: { decision: 'approve', learnings: '  Preserve version history. Keep the source.  ' },
    answeredBy: 'reviewer',
    answeredByName: 'Ada',
    ...answer,
  });
  const delivery = await deliverWorkflowSignals({
    outbox: platform.outbox,
    executionId,
    workflow: {
      signal: async (signal) => ({
        accepted: signal.runId === orchestratorRunId && signal.payload.humanTaskId === humanTaskId,
      }),
    },
  });
  expect(delivery.delivered).toBe(1);
  await platform.controllerActivities.resumeHumanTask({
    ...scope,
    executionId,
    orchestratorRunId,
    humanTaskId,
    stageInstanceId,
    unitSlug: gate.unitSlug,
  });
  if (receipt)
    await platform.execution.putReceipt({
      executionId,
      stageInstanceId,
      attempt,
      humanTaskId,
      kind: 'stage-approval',
      choice: 'approve',
      decidedBy: 'reviewer',
      detail: { learnings: 'offered' },
      ...receipt,
    });
  return input;
};

it('records the approved learning once and preserves later edits on a delayed replay', async () => {
  const input = await approval();
  const record = () => platform.controllerActivities.recordGateLearning(input);
  const [result, retry] = await Promise.all([record(), record()]);
  expect(retry).toEqual(result);
  expect(result).toEqual({
    ok: true,
    id: expect.stringMatching(/^gate-learning-design-[0-9a-f]{12}$/),
    layer: 'project-learnings',
  });
  expect(await versions(input, 'LearningRule')).toEqual([
    expect.objectContaining({
      id: result.id,
      layer: 'project-learnings',
      title: 'Preserve version history.',
      content: 'Preserve version history. Keep the source.',
      recorded_by: 'reviewer',
      recorded_by_name: 'Ada',
      recorded_at_stage: 'design',
      source: 'gate-learnings-ritual',
      created_by_intent_id: input.intentId,
      created_by_stage_instance_id: input.stageInstanceId,
    }),
  ]);
  await platform.knowledge.recordLearningRule(
    input,
    { id: result.id, content: 'A later revision' },
    owner,
  );
  expect(await record()).toEqual(result);
  expect((await versions(input, 'LearningRule')).map((row) => row.content)).toEqual([
    'Preserve version history. Keep the source.',
    'A later revision',
  ]);
  const records = await platform.execution.getExecutionRecords(input.executionId);
  expect(records.events).toEqual([
    expect.objectContaining({
      eventType: 'v2.learning.recorded',
      actor: 'Ada',
      detail: { id: result.id, layer: result.layer },
    }),
  ]);
  expect(records.events[0].eventId).not.toContain(input.humanTaskId);
  const hints = await platform.applicationEvents.claim({ projectId: input.projectId });
  expect(hints.map((h) => h.payload)).toEqual([
    expect.objectContaining({
      action: 'knowledge.changed',
      intentId: input.intentId,
      refresh: true,
    }),
  ]);
});

it('does not credit a previous reviewer when a later approval has no display name', async () => {
  const first = await approval();
  const second = await approval({
    projectId: first.projectId,
    answer: { answeredBy: 'other', answeredByName: null },
    receipt: { decidedBy: 'other' },
  });
  await platform.controllerActivities.recordGateLearning(first);
  await platform.controllerActivities.recordGateLearning(second);
  const rows = await versions(first, 'LearningRule');
  expect(rows.map((row) => row.recorded_by)).toEqual(['reviewer', 'other']);
  expect(rows[0].recorded_by_name).toBe('Ada');
  expect(rows[1].recorded_by_name).toBeFalsy();
});

it.each([
  ['missing receipt', { receipt: null }],
  ['different gate', { receipt: { humanTaskId: 'other' } }],
  ['different approver', { receipt: { decidedBy: 'other' } }],
  [
    'unapproved answer',
    { answer: { answer: { decision: 'request-changes', learnings: 'Never record me' } } },
  ],
  ['rejected gate', { answer: { status: 'rejected' } }],
  ['ordinary question', { gate: { kind: 'question' } }],
  ['lane gate', { gate: { laneGate: true, unitSlug: 'api' } }],
  ['disabled ritual', { gate: { learningsRitual: false } }],
  ['disallowed approval', { gate: { options: ['request-changes'] } }],
  [
    'missing override reason',
    {
      gate: { options: ['override-and-approve'] },
      answer: { answer: { decision: 'override-and-approve', learnings: 'Do not record' } },
      receipt: { choice: 'override-and-approve' },
    },
  ],
  ['different receipt attempt', { receipt: { attempt: 1 } }],
  ['receipt without an offered learning', { receipt: { detail: { learnings: 'none' } } }],
  ['autonomous receipt', { receipt: { detail: { autonomous: true, learnings: 'offered' } } }],
])('refuses to record a learning with a %s', async (_, fixture) => {
  const input = await approval(fixture);
  await expect(platform.controllerActivities.recordGateLearning(input)).rejects.toMatchObject({
    code: 'CONDITION_FAILED',
  });
  expect(await versions(input, 'LearningRule')).toEqual([]);
  expect((await platform.execution.getExecutionRecords(input.executionId)).events).toEqual([]);
});

it('leaves an empty approval alone and never accepts caller-supplied author, content or authority', async () => {
  const input = await approval({
    answer: { answer: { decision: 'approve', learning: '   ' } },
    receipt: { detail: { learnings: 'none' } },
  });
  await expect(platform.controllerActivities.recordGateLearning(input)).resolves.toEqual({
    ok: false,
    reason: 'missing_input',
  });
  for (const extra of [{ recordedBy: 'forged' }, { learnings: 'forged' }, { ownership: owner }]) {
    await expect(
      platform.controllerActivities.recordGateLearning({ ...input, ...extra }),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_FIELD' });
  }
  expect(await versions(input, 'LearningRule')).toEqual([]);
});

it('checks the captured run, space, intent and stage attempt even if a newer run is active', async () => {
  const input = await approval();
  const record = (fields) =>
    platform.controllerActivities.recordGateLearning({ ...input, ...fields });
  await expect(record({ orchestratorRunId: undefined })).rejects.toMatchObject({
    code: 'INVALID_IDENTIFIER',
  });
  for (const wrong of [
    { projectId: randomUUID() },
    { intentId: randomUUID() },
    { attempt: 1 },
    { stageInstanceId: 'other' },
  ]) {
    await expect(record(wrong)).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
  }
  await platform.execution.updateExecution({
    executionId: input.executionId,
    status: 'RUNNING',
    orchestratorRunId: 'run-2',
  });
  for (const orchestratorRunId of ['run-1', 'run-2']) {
    await expect(record({ orchestratorRunId })).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
  }
  expect(await versions(input, 'LearningRule')).toEqual([]);
});

it('accepts an offered override with its recorded reason and the singular learning field', async () => {
  const input = await approval({
    gate: { options: ['override-and-approve'] },
    answer: {
      answer: { decision: 'override-and-approve', reason: 'Reviewed', learning: 'Keep this.' },
    },
    receipt: { choice: 'override-and-approve' },
  });
  await expect(platform.controllerActivities.recordGateLearning(input)).resolves.toMatchObject({
    ok: true,
  });
  expect((await versions(input, 'LearningRule'))[0].content).toBe('Keep this.');
});

it('rejects a cancellation committed while the learning activity waits for the run lock', async () => {
  const input = await approval();
  const blocker = await pool.connect();
  const { promise: waiting, resolve } = Promise.withResolvers();
  const repository = interceptKnowledgeQuery((sql) => {
    if (sql.startsWith('SELECT data FROM executions')) resolve();
  });
  try {
    await blocker.query('BEGIN');
    await blocker.query(
      `UPDATE executions SET status='CANCELLED', data=data || '{"status":"CANCELLED"}'::jsonb WHERE execution_id=$1`,
      [input.executionId],
    );
    const pending = expect(repository.recordGateLearning(input)).rejects.toMatchObject({
      code: 'CONDITION_FAILED',
    });
    await waiting;
    await blocker.query('COMMIT');
    await pending;
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
  }
  expect(await versions(input, 'LearningRule')).toEqual([]);
  expect((await platform.execution.getExecutionRecords(input.executionId)).events).toEqual([]);
});

it('rolls back the learning and timeline on outbox failure, leaving the approval intact for retry', async () => {
  const input = await approval();
  const faulty = interceptKnowledgeQuery((sql) => {
    if (sql.includes('INSERT INTO application_events')) throw new Error('Injected outbox failure');
  });
  await expect(faulty.recordGateLearning(input)).rejects.toThrow('Injected outbox failure');
  expect(await versions(input, 'LearningRule')).toEqual([]);
  expect(await platform.knowledge.getLearningRules(input)).toEqual([]);
  const records = await platform.execution.getExecutionRecords(input.executionId);
  expect(records.events).toEqual([]);
  expect(records.humanTasks[0].status).toBe('answered');
  expect(records.receipts[0].choice).toBe('approve');
  await expect(platform.controllerActivities.recordGateLearning(input)).resolves.toMatchObject({
    ok: true,
  });
  expect(await versions(input, 'LearningRule')).toHaveLength(1);
});
