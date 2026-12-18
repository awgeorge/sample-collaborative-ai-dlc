import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { filesFromCompatibilityFixture } from '../../aidlc-compatibility.js';
import { buildReleaseBundle } from '../../aidlc-release.js';
import { createDatabase, migrateDatabase } from '../postgres/database.js';
import { createPostgresPlatform } from '../postgres/index.js';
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
