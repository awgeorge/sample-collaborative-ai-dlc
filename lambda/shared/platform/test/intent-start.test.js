import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { filesFromCompatibilityFixture } from '../../aidlc-compatibility.js';
import { buildReleaseBundle } from '../../aidlc-release.js';
import { createDatabase, migrateDatabase } from '../postgres/database.js';
import { createPostgresPlatform } from '../postgres/index.js';
import { withIntentDrain } from '../postgres/intent-drain.js';
import { createCopilotAuthorizationRepository } from '../postgres/copilot-authorizations.js';
import { projectInput } from '../project-input.js';
import { loadIntentPlan } from '../intent-workflow.js';

const intentLaunch = {
  model: 'selected-model',
  route: 'a'.repeat(64),
  oauthClientId: randomUUID(),
  releaseSha256: 'b'.repeat(64),
};
const database = 'intent_start_' + randomUUID().replaceAll('-', '');
let root, pool, platform, owner, other, actor, release, controller;
const user = () =>
  platform.identities.resolve({ issuer: 'https://issuer.invalid', subject: randomUUID() });
beforeAll(async () => {
  const url = new URL(process.env.PLATFORM_TEST_DATABASE);
  root = createDatabase({ provider: 'local', connectionString: url.href });
  await root.query('CREATE DATABASE "' + database + '"');
  url.pathname = '/' + database;
  pool = createDatabase({ provider: 'local', connectionString: url.href });
  await migrateDatabase(pool);
  await pool.query(
    await readFile(new URL('../../../../infra/azure/intent-drain.sql', import.meta.url), 'utf8'),
  );
  await withIntentDrain(pool, (_, setActive) => setActive(null, intentLaunch.releaseSha256));
  const objects = new Map();
  platform = await createPostgresPlatform({
    intentLaunch,
    provider: 'local',
    pool,
    binding: {
      provider: 'local',
      adapterVersion: 1,
      schemaVersion: 1,
      workflowHost: 'test',
      workflowVersion: '1',
      runtimeProfile: 'offline',
    },
    blobs: {
      async put(_, bytes) {
        const ref = randomUUID();
        objects.set(ref, bytes);
        return { ref };
      },
      async get(_, ref) {
        return objects.get(ref);
      },
    },
  });
  owner = await user();
  other = await user();
  actor = { userId: other, groups: ['platform-admin'] };
  controller = platform.controllerActivities.intentWorkflow;
  const profileId = 'current-stable';
  const fixture = JSON.parse(
    await readFile(
      new URL('../../test/fixtures/aidlc-compatibility/current-stable.json', import.meta.url),
      'utf8',
    ),
  );
  const bundle = buildReleaseBundle({
    profileId,
    files: filesFromCompatibilityFixture({ profileId, fixture }),
  });
  await platform.library.repository.publishReleaseBundle({ bundle, publishedBy: other });
  const { release: registered } = await platform.releases.registerRelease({ actor, profileId });
  release = await platform.releases.updateRelease({
    actor,
    releaseId: registered.releaseId,
    expectedRevision: registered.revision,
    patch: { supportState: 'certified', visible: true },
  });
  await platform.releases.setChannel({
    actor,
    channel: 'stable',
    releaseId: release.releaseId,
    expectedRevision: null,
  });
});
afterAll(async () => {
  await pool?.end();
  if (root) {
    await root.query('DROP DATABASE "' + database + '"');
    await root.end();
  }
});

async function space(workflowId = 'aidlc-v2') {
  const projectId = randomUUID();
  const settings = projectInput(
    { name: 'Test', workflowId },
    { create: true, now: new Date().toISOString() },
  );
  await platform.membership.createOwnedProject({
    userId: owner,
    projectId,
    name: settings.name,
    settings,
  });
  return { projectId, userId: owner };
}

async function fork() {
  const workflowId = randomUUID();
  const stageId = randomUUID();
  const block = (version) =>
    platform.library.repository.putBlock({
      tenantId: 'default',
      type: 'STAGE',
      blockId: stageId,
      version,
      content: {
        id: stageId,
        tenantId: 'default',
        type: 'STAGE',
        version,
        phase: 'inception',
        mode: 'inline',
        humanValidation: version === 1 ? 'required' : 'none',
      },
    });
  await block(1);
  const publish = (workflowVersion) =>
    platform.library.repository.putWorkflowVersion({
      tenantId: 'default',
      workflowId,
      workflowVersion,
      content: {
        workflowId,
        workflowVersion,
        placements: [
          { stageTenant: 'default', stageId, order: 0, scopeMembership: { feature: 'EXECUTE' } },
        ],
        phases: [],
        ruleRefs: [],
        scopeRefs: [],
      },
    });
  await publish(1);
  return { scope: await space(workflowId), stageId, block, publish };
}

it('creates a draft from stable and ties it to the immutable published closure and project', async () => {
  const scope = await space();
  const draft = await controller.drafts.save({
    ...scope,
    input: { title: 'First draft', scope: 'bugfix' },
  });
  expect(draft).toMatchObject({
    status: 'DRAFT',
    scope: 'bugfix',
    workflowId: 'aidlc-v2',
    workflowVersion: 1,
    methodologyRelease: { releaseId: release.releaseId },
    startedBy: owner,
    draftRevision: 0,
  });
  expect(draft.aidlcRepoRef).toBe(draft.methodologyRelease.sourceSha);
  expect(draft.methodologyRelease.closureDigest).toMatch(/^[a-f0-9]{64}$/);
  expect(await platform.knowledge.getIntent({ ...scope, intentId: draft.intentId })).toMatchObject({
    title: 'First draft',
  });
  expect(platform.execution.drafts).toBeUndefined();
});

it('preserves the approved user stage and workflow across edits and project changes', async () => {
  const { scope, stageId, block, publish } = await fork();
  const draft = await controller.drafts.save({
    ...scope,
    input: { prompt: 'Build', methodologyReleaseId: release.releaseId },
  });
  expect(draft.methodologyPins.STAGE[stageId]).toEqual({ tenantId: 'default', version: 1 });
  await block(2);
  await publish(2);
  await platform.knowledge.updateProject({ ...scope, patch: { workflowId: 'aidlc-v2' } });
  const edit = {
    ...scope,
    intentId: draft.intentId,
    input: { ifDraftRevision: 0, prompt: 'Updated' },
  };
  const saved = await controller.drafts.save(edit);
  expect(saved.workflowId).toBe(draft.workflowId);
  expect(saved.workflowVersion).toBe(1);
  const plan = await loadIntentPlan(platform.library, saved);
  expect(plan.stages[0]).toMatchObject({ stageId, stageVersion: 1, humanValidation: 'required' });
  await expect(controller.drafts.save(edit)).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
});

it('does not accept client-owned pins, hidden versions, invalid plans or unauthorized configuration', async () => {
  const scope = await space();
  const save = (input) => controller.drafts.save({ ...scope, input: { prompt: 'Work', ...input } });
  await expect(
    controller.drafts.save({ ...scope, userId: other, input: { prompt: 'Work' } }),
  ).rejects.toMatchObject({ code: 'SPACE_FORBIDDEN' });
  for (const input of [
    { startedBy: other },
    { platform: {} },
    { methodologyRelease: {} },
    { methodologyPins: {} },
    { methodologyReleaseTest: true },
    { agentCli: 'copilot' },
    { orchestratorRunId: randomUUID() },
  ]) {
    await expect(save(input)).rejects.toMatchObject({ code: 'UNSUPPORTED_FIELD' });
  }
  await expect(save({ methodologyReleaseId: 'unknown' })).rejects.toMatchObject({
    code: 'release_not_found',
  });
  await expect(save({ scope: 'unknown' })).rejects.toMatchObject({ code: 'INVALID_SCOPE' });
  expect(
    (await pool.query('SELECT 1 FROM executions WHERE project_id=$1', [scope.projectId])).rowCount,
  ).toBe(0);
});

it('configures the saved business draft once at its current revision and refuses stale or foreign edits', async () => {
  const scope = await space();
  const pending = await platform.execution.createBusinessDraft({
    ...scope,
    input: { draftOnly: true, prompt: 'Describe this' },
  });
  const configure = {
    ...scope,
    intentId: pending.intentId,
    input: {
      ifDraftRevision: 0,
      configuration: { kind: 'aidlc', initial: true, constructionGateAutonomy: 'gated' },
    },
  };
  await expect(controller.drafts.save({ ...configure, userId: other })).rejects.toMatchObject({
    code: 'SPACE_FORBIDDEN',
  });
  const results = await Promise.allSettled([
    controller.drafts.save(configure),
    controller.drafts.save(configure),
  ]);
  expect(results.filter((e) => e.status === 'fulfilled')).toHaveLength(1);
  expect(results.find((e) => e.status === 'rejected').reason.code).toBe('CONDITION_FAILED');
  const draft = await platform.execution.getExecution(pending.intentId);
  expect(draft).toMatchObject({
    status: 'DRAFT',
    draftRevision: 1,
    startedBy: owner,
    prompt: 'Describe this',
    cliModels: { copilot: intentLaunch.model },
    methodologyRelease: { releaseId: release.releaseId },
  });
  expect(draft.configurationPending).toBeUndefined();
  await expect(
    controller.drafts.save({ ...configure, input: { ...configure.input, ifDraftRevision: 1 } }),
  ).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
  const request = {
    ...scope,
    intentId: draft.intentId,
    input: {
      ifDraftRevision: 1,
      scope: 'bugfix',
      title: 'Updated',
      prompt: 'Saved',
      composedGrid: null,
      skipStageIds: null,
      aidlcSettings: null,
    },
  };
  await expect(controller.drafts.save(request)).resolves.toMatchObject({
    draftRevision: 2,
    scope: 'bugfix',
  });
  expect(
    (await pool.query('SELECT 1 FROM workflow_outbox WHERE execution_id=$1', [draft.intentId]))
      .rowCount,
  ).toBe(0);
});

async function connect(userId, oauthClientId = intentLaunch.oauthClientId) {
  return createCopilotAuthorizationRepository(pool).connect({
    userId,
    expectedRevision: 0,
    connection: {
      status: 'connected',
      oauthClientId,
      githubUserId: randomUUID(),
      connectionId: randomUUID(),
      secretReference: { name: 'test', version: randomUUID().replaceAll('-', '') },
    },
  });
}
async function prepared() {
  const { scope } = await fork();
  const draft = await controller.drafts.save({ ...scope, input: { prompt: 'Run this' } });
  const userId = await user();
  await platform.membership.change({
    spaceId: scope.projectId,
    userId,
    actorId: owner,
    role: 'member',
    action: 'member-added',
  });
  const request = {
    ...scope,
    userId,
    intentId: draft.intentId,
    input: { agentCli: 'copilot', ifDraftRevision: 0 },
  };
  const signals = async () =>
    (
      await pool.query('SELECT run_id,signal_name FROM workflow_outbox WHERE execution_id=$1', [
        draft.intentId,
      ])
    ).rows;
  return { draft, request, signals };
}

it('admits one run and one start signal under concurrent retries, using the starter’s connection', async () => {
  const { request, draft, signals } = await prepared();
  const { userId, intentId, projectId } = request;
  await expect(controller.start(request)).rejects.toMatchObject({
    code: 'COPILOT_RECONNECT_REQUIRED',
  });
  expect(await platform.execution.getExecution(intentId)).toEqual(draft);
  const connection = await connect(userId);
  const [started, retried] = await Promise.all([
    controller.start(request),
    controller.start(request),
  ]);
  expect(started).toEqual(retried);
  expect(started).toMatchObject({
    status: 'CREATED',
    startedBy: userId,
    draftCreatorId: owner,
    agentCli: 'copilot',
    credentialBinding: { userId, connectionId: connection.connectionId },
  });
  expect(started.credentialBinding).not.toHaveProperty('secretReference');
  const { orchestratorRunId } = started;
  expect(await signals()).toEqual([{ run_id: orchestratorRunId, signal_name: 'intent-start' }]);
  const scope = { projectId, intentId, orchestratorRunId, route: intentLaunch.route };
  await expect(controller.status(scope)).resolves.toEqual({ state: 'CREATED' });
  await expect(controller.status({ ...scope, route: 'wrong' })).rejects.toMatchObject({
    code: 'CONDITION_FAILED',
  });
  await expect(controller.start({ ...request, userId: owner })).rejects.toMatchObject({
    code: 'CONDITION_FAILED',
  });
});

it('rejects stale edits, request-owned authority, a different OAuth app and disabled admission', async () => {
  const { request, draft, signals } = await prepared();
  const start = (patch) => controller.start({ ...request, input: { ...request.input, ...patch } });
  for (const key of [
    'route',
    'orchestratorRunId',
    'startedBy',
    'model',
    'credentialBinding',
    'workflowVersion',
  ])
    await expect(start({ [key]: 'forged' })).rejects.toMatchObject({ code: 'UNSUPPORTED_FIELD' });
  await expect(start({ agentCli: 'codex' })).rejects.toMatchObject({ code: 'agent_cli_required' });
  await expect(start({ ifDraftRevision: 2 })).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
  await expect(controller.start({ ...request, userId: other })).rejects.toMatchObject({
    code: 'SPACE_FORBIDDEN',
  });
  await connect(request.userId, randomUUID());
  await expect(start()).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
  await withIntentDrain(pool, async (_, setActive) => {
    await expect(start()).rejects.toMatchObject({ code: 'INTENT_DRAINING' });
    await setActive(intentLaunch.releaseSha256, null);
  });
  try {
    await expect(start()).rejects.toMatchObject({ code: 'INTENT_DRAINING' });
  } finally {
    await withIntentDrain(pool, (_, setActive) => setActive(null, intentLaunch.releaseSha256));
  }
  expect(await platform.execution.getExecution(draft.intentId)).toEqual(draft);
  expect(await signals()).toEqual([]);
});

it('rolls back the run and starter claim when the outbox insert fails', async () => {
  const { draft, request, signals } = await prepared();
  await connect(request.userId);
  await pool.query(
    "ALTER TABLE workflow_outbox ADD CONSTRAINT fail_test_start CHECK(signal_name<>'intent-start') NOT VALID",
  );
  try {
    await expect(controller.start(request)).rejects.toMatchObject({ code: '23514' });
    expect(await signals()).toEqual([]);
    expect(await platform.execution.getExecution(draft.intentId)).toEqual(draft);
    expect(
      (await pool.query('SELECT 1 FROM process_records WHERE execution_id=$1', [draft.intentId]))
        .rowCount,
    ).toBe(0);
  } finally {
    await pool.query('ALTER TABLE workflow_outbox DROP CONSTRAINT fail_test_start');
  }
  await expect(controller.start(request)).resolves.toMatchObject({ status: 'CREATED' });
});
