import { localCollector } from './telemetry-fixture.js';
import { createPlatformAuthorization } from '../authorization.js';
import { createCollaborationAccess } from '../collaboration.js';
import { PostgresStore } from '../../../yjs-server/postgres-store.js';
import { createPlatformCollaborationServer } from '../../../yjs-server/platform-service.js';
import { readConfig } from '../../../yjs-server/config.js';
import { connectClient } from '../../../yjs-server/test/helpers.js';
import { pinAnswerFiles } from '../postgres/intent-gate-files.js';
import { BlobServiceClient } from '@azure/storage-blob';
import { createAzuriteBlobStore } from '../azure/blob.js';
import { createGitHubIssues } from '../intent-github-issues.js';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { filesFromCompatibilityFixture } from '../../aidlc-compatibility.js';
import { generateStagePolicies } from '../../stage-responsibilities.js';
import { buildReleaseBundle } from '../../aidlc-release.js';
import { createDatabase, migrateDatabase } from '../postgres/database.js';
import { createPostgresPlatform } from '../postgres/index.js';
import { createPostgresExecutionRepository } from '../postgres/execution.js';
import { withIntentDrain } from '../postgres/intent-drain.js';
import { createCopilotAuthorizationRepository } from '../postgres/copilot-authorizations.js';
import { projectInput } from '../project-input.js';
import { createAzureApi } from '../../../azure-api/http.js';
import { createIntentClient, intentRoute } from '../../../azure-api/intent-client.js';
import { azureIntentLaunchConfiguration } from '../../../azure-api/config.js';
import { deliverWorkflowSignals } from '../workflow-signals.js';
import { loadIntentPlan } from '../intent-workflow.js';
import { intentGitBranch } from '../intent-github.js';

import { GATE_ANSWER_MAX_BYTES, gateAnswerBytes } from '../../gate-answer.js';
import { artifact } from './artifact-fixture.js';
import { createIntentCopilotAuthorization } from '../postgres/intent-copilot.js';
import { gatewayPolicyDigest } from '../../gateway-grant.js';

const objects = new Map();
const taskHub = { name: 'IntentRunV1', account: 'sampleijobs' };
const intentLaunch = {
  model: 'selected-model',
  route: intentRoute(taskHub),
  oauthClientId: randomUUID(),
  releaseSha256: 'b'.repeat(64),
};
const database = 'intent_start_' + randomUUID().replaceAll('-', '');
const approvedRepos = [];
const issueFetch = vi.fn();
const issues = createGitHubIssues({
  origin: 'https://dashboard.invalid',
  bindings: approvedRepos,
  access: async () => ({ fetchImpl: issueFetch }),
});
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

  platform = await createPostgresPlatform({
    intentLaunch: { ...intentLaunch, github: approvedRepos, issues },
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

async function space(workflowId = 'aidlc-v2', gitRepo, repos) {
  const projectId = randomUUID();
  const settings = projectInput(
    { name: 'Test', workflowId, ...(gitRepo && { gitRepo }), ...(repos && { repos }) },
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

async function fork(twoStages = false, parallel = false, { gitRepo, repos, reviewBuild } = {}) {
  const workflowId = randomUUID();
  const stageId = randomUUID();
  const firstId = randomUUID(),
    buildId = randomUUID();
  const block = (version, id = stageId) =>
    platform.library.repository.putBlock({
      tenantId: 'default',
      type: 'STAGE',
      blockId: id,
      version,
      content: {
        id,
        tenantId: 'default',
        type: 'STAGE',
        version,
        phase: 'inception',
        mode: 'inline',
        humanValidation:
          version === 1 && (id === stageId || (reviewBuild && id === buildId))
            ? 'required'
            : 'none',
        ...(parallel &&
          (id === firstId
            ? { produces: ['unit-of-work-dependency'] }
            : { forEach: 'unit-of-work' })),
      },
    });
  await block(1);
  if (parallel) await block(1, buildId);
  if (twoStages) await block(1, firstId);
  const publish = (workflowVersion) =>
    platform.library.repository.putWorkflowVersion({
      tenantId: 'default',
      workflowId,
      workflowVersion,
      content: {
        workflowId,
        workflowVersion,
        placements: [
          ...(twoStages
            ? [
                {
                  stageTenant: 'default',
                  stageId: firstId,
                  order: 0,
                  scopeMembership: { feature: 'EXECUTE' },
                },
              ]
            : []),
          ...(parallel
            ? [
                {
                  stageTenant: 'default',
                  stageId: buildId,
                  order: 1,
                  scopeMembership: { feature: 'EXECUTE' },
                },
              ]
            : []),
          { stageTenant: 'default', stageId, order: 2, scopeMembership: { feature: 'EXECUTE' } },
        ],
        phases: [],
        ruleRefs: [],
        scopeRefs: [],
      },
    });
  await publish(1);
  return { scope: await space(workflowId, gitRepo, repos), stageId, block, publish };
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
  const pinned = await loadIntentPlan(platform.library, draft);
  expect(pinned.stages.length).toBeGreaterThan(0);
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
  await expect(controller.drafts.save(edit)).rejects.toMatchObject({ code: 'edit_conflict' });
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
async function prepared(twoStages = false, parallel = false, options) {
  const { scope } = await fork(twoStages, parallel, options);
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

it('declines repository-backed fan-out before publishing a hosted start', async () => {
  const { request, signals, draft } = await prepared(true, true, { gitRepo: 'project/example' });
  await connect(request.userId);
  await expect(controller.start(request)).rejects.toMatchObject({
    code: 'UNSUPPORTED_INTENT_PLAN',
  });
  expect(await signals()).toEqual([]);
  expect(await platform.execution.getExecution(request.intentId)).toEqual(draft);
});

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
  await expect(start({ ifDraftRevision: undefined })).rejects.toMatchObject({
    code: 'edit_precondition_required',
  });
  await expect(start({ ifDraftRevision: 2 })).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
  await expect(controller.start({ ...request, userId: other })).rejects.toMatchObject({
    code: 'SPACE_FORBIDDEN',
  });
  await connect(request.userId, randomUUID());
  await expect(start()).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
  await withIntentDrain(pool, async (_, setActive) => {
    await expect(start()).rejects.toMatchObject({ code: 'INTENT_DRAINING' });
    await setActive(intentLaunch.releaseSha256, 'a'.repeat(64));
  });
  try {
    await expect(start()).rejects.toMatchObject({ code: 'INTENT_DRAINING' });
    await withIntentDrain(pool, (_, setActive) => setActive('a'.repeat(64), null));
    await expect(start()).rejects.toMatchObject({ code: 'INTENT_DRAINING' });
  } finally {
    await withIntentDrain(pool, (_, setActive) => setActive(null, intentLaunch.releaseSha256));
  }
  expect(await platform.execution.getExecution(draft.intentId)).toEqual(draft);
  expect(await signals()).toEqual([]);
});

it('rechecks the starter’s membership after the pinned library read', async () => {
  const { draft, request, signals } = await prepared();
  const { projectId, userId } = request;
  await connect(userId);
  const { intentWorkflow } = createPostgresExecutionRepository(pool, {
    binding: platform.binding,
    intentLaunch,
    library: {
      async loadLibrary(selection) {
        const library = await platform.library.loadLibrary(selection);
        await platform.membership.change({
          spaceId: projectId,
          userId,
          actorId: owner,
          role: null,
          before: await platform.membership.get(projectId, userId),
          action: 'member-removed',
        });
        return library;
      },
    },
  });
  await expect(intentWorkflow.start(request)).rejects.toMatchObject({ code: 'SPACE_FORBIDDEN' });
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

function api(userId, enabled = true, host = platform, telemetry) {
  const handle = createAzureApi({
    telemetry,
    origin: 'https://dashboard.invalid',
    platform: {
      ...host,
      controllerActivities: enabled ? host.controllerActivities : {},
      identity: {
        validateAccessToken: async () => ({
          userId,
          groups: userId === other ? ['platform-admin'] : [],
        }),
      },
    },
  });
  return async (path, method = 'GET', body, contentType) => {
    const response = await handle(
      new Request('https://api.invalid/api' + path, {
        method,
        headers: {
          'Content-Type': contentType ?? 'application/json',
          Authorization: 'Bearer fixture',
        },
        ...(body !== undefined && { body: contentType ? body : JSON.stringify(body) }),
      }),
    );
    if (response.status === 204 || response.body instanceof Uint8Array) return response;
    return { status: response.status, body: JSON.parse(response.body) };
  };
}

it('readiness checks current admission and schema without submitting a run', async () => {
  const request = api(owner);
  const path = '/platform/readiness';
  const unavailable = { status: 503, body: { code: 'PLATFORM_NOT_READY', ready: false } };
  const expected = {
    status: 200,
    body: {
      provider: 'azure',
      ready: true,
      intentReleaseSha256: intentLaunch.releaseSha256,
      cloudQualified: false,
    },
  };
  const signals = async () => (await pool.query('SELECT count(*) FROM workflow_outbox')).rows;
  const before = await signals();
  expect(await request(path)).toEqual(expected);
  await withIntentDrain(pool, async (_, setActive) => {
    expect(await request(path)).toEqual(unavailable);
    await setActive(intentLaunch.releaseSha256, 'f'.repeat(64));
  });
  try {
    expect(await request(path)).toEqual(unavailable);
  } finally {
    await withIntentDrain(pool, (_, setActive) =>
      setActive('f'.repeat(64), intentLaunch.releaseSha256),
    );
  }
  const {
    rows: [{ checksum }],
  } = await pool.query('SELECT checksum FROM aidlc_schema WHERE version=1');
  try {
    await pool.query("UPDATE aidlc_schema SET checksum='changed' WHERE version=1");
    expect(await request(path)).toEqual(unavailable);
  } finally {
    await pool.query('UPDATE aidlc_schema SET checksum=$1 WHERE version=1', [checksum]);
  }
  expect(await request(path)).toEqual(expected);
  expect(await signals()).toEqual(before);
});

it('requires explicit hosted startup and selects the separate task hub without exposing a client to the API', () => {
  const env = {
    INTENT_HUB_NAME: taskHub.name,
    INTENT_STORAGE_ACCOUNT: taskHub.account,
    INTENT_RELEASE_SHA256: intentLaunch.releaseSha256,
    INTENT_COPILOT_MODEL: intentLaunch.model,
    COPILOT_OAUTH_CLIENT_ID: intentLaunch.oauthClientId,
  };
  expect(azureIntentLaunchConfiguration(env)).toBeUndefined();
  for (const service of ['queue', 'table', 'blob']) {
    expect(() =>
      azureIntentLaunchConfiguration({
        ...env,
        AZURE_INTENT_START_ENABLED: 'true',
        [`QuorumStorage__${service}ServiceUri`]: `https://${taskHub.account}.${service}.core.windows.net/`,
      }),
    ).toThrow('A dedicated intent route is required');
  }
  expect(azureIntentLaunchConfiguration({ ...env, AZURE_INTENT_START_ENABLED: 'true' })).toEqual(
    intentLaunch,
  );
  expect(() =>
    azureIntentLaunchConfiguration({
      ...env,
      AZURE_INTENT_START_ENABLED: 'true',
      QUORUM_STORAGE_ACCOUNT: taskHub.account,
    }),
  ).toThrow();
  expect(() =>
    azureIntentLaunchConfiguration({ ...env, AZURE_INTENT_START_ENABLED: '1' }),
  ).toThrow();
});

it('follows the dashboard draft, configure, edit and start path into the dedicated Durable listener', async () => {
  const {
    scope: { projectId },
  } = await fork();
  const path = '/projects/' + projectId + '/intents';
  const call = api(owner);
  const off = api(owner, false);
  expect((await off('/platform/capabilities')).body.executionEnabled).toBe(false);
  expect((await off(path, 'POST', { prompt: 'Disabled' })).status).toBe(501);
  expect((await call('/aidlc-release-channels')).body.pinningEnabled).toBe(true);
  const created = await call(path, 'POST', { draftOnly: true, prompt: 'Do the work' });
  expect(created).toMatchObject({
    status: 201,
    body: {
      configurationPending: true,
      executionEnabled: true,
      hostedCopilot: { model: intentLaunch.model },
    },
  });
  const intentId = created.body.id;
  const resource = path + '/' + intentId;
  const launch = resource + '/start';
  expect((await call(launch, 'POST', { agentCli: 'copilot' })).body.code).toBe(
    'intent_configuration_required',
  );
  const configured = await call(resource, 'PATCH', {
    ifDraftRevision: 0,
    configuration: { kind: 'aidlc', initial: true, constructionGateAutonomy: 'gated' },
  });
  expect(configured).toMatchObject({
    status: 200,
    body: {
      status: 'DRAFT',
      draftRevision: 1,
      methodologyRelease: { releaseId: release.releaseId },
    },
  });
  expect((await call(resource, 'PATCH', { ifDraftRevision: 1, aidlcSettings: {} })).body.code).toBe(
    'selection_required_with_settings',
  );
  const edited = await call(resource, 'PATCH', {
    ifDraftRevision: 1,
    prompt: 'Revised',
    scope: 'feature',
    skipStageIds: null,
    composedGrid: null,
    aidlcSettings: { existingCode: true },
  });
  expect(edited).toMatchObject({
    status: 200,
    body: { draftRevision: 2, aidlcSettingsDropped: ['existingCode'] },
  });
  const state = (await call(resource + '?editState=draft')).body;
  expect(state).toEqual({ draftRevision: 2, status: 'DRAFT' });
  expect((await call(resource)).body.intent).not.toHaveProperty('aidlcSettingsDropped');
  expect((await call(launch, 'POST', { agentCli: 'copilot' })).status).toBe(428);
  expect((await call(resource)).body.intent).toMatchObject({
    executionEnabled: true,
    hostedCopilot: { model: intentLaunch.model },
  });
  const input = { agentCli: 'copilot', ifDraftRevision: 2 };
  expect((await off(launch, 'POST', input)).status).toBe(501);
  expect((await api(other)(launch, 'POST', input)).status).toBe(403);
  expect((await call(launch, 'POST', { ...input, route: 'forged' })).status).toBe(400);
  await connect(owner);
  const started = await call(launch, 'POST', input);
  expect(started).toMatchObject({ status: 200, body: { status: 'CREATED', agentCli: 'copilot' } });
  expect(started.body.credentialConnection).toBeNull();
  expect((await call(resource)).body.intent).toMatchObject({
    credentialConnection: null,
    credentialSource: 'user',
    status: 'CREATED',
  });
  for (const field of [
    'credentialBinding',
    'connectionId',
    'orchestratorRunId',
    'intentRoute',
    'intentOAuthClientId',
    'intentReleaseSha256',
  ])
    expect(started.body).not.toHaveProperty(field);
  const client = {
    taskHubName: taskHub.name,
    getStatus: async () => null,
    startNew: vi.fn(async (_, opts) => opts.instanceId),
  };
  const workflow = createIntentClient({ client, taskHub, intent: controller });
  const relay = () =>
    deliverWorkflowSignals({ outbox: platform.outbox, workflow, executionId: intentId });
  expect(await relay()).toEqual({ delivered: 1 });
  expect(await relay()).toEqual({ delivered: 0 });
  expect(client.startNew).toHaveBeenCalledOnce();
  const [name, { input: run }] = client.startNew.mock.calls[0];
  expect(name).toBe('intent-run-v1');
  expect(run).toMatchObject({ projectId, intentId, route: intentLaunch.route });
  const dispatch = vi.fn(async () => ({ accepted: true }));
  const step = () => controller.step(run, { activities: platform.controllerActivities, dispatch });
  await step();
  await step();
  expect(dispatch).toHaveBeenCalledOnce();
  const { stage, ownership } = dispatch.mock.calls[0][0];
  const { stageInstanceId } = stage;
  await platform.execution.updateStageState({
    executionId: intentId,
    stageInstanceId,
    ownership,
    state: 'SUCCEEDED',
  });
  await controller.completeStage(run, {
    stageInstanceId,
    stageCallbackId: ownership.stageCallbackId,
    state: 'SUCCEEDED',
  });
  await step();
  const parked = (await call(resource)).body.intent;
  expect(parked.status).toBe('WAITING');
  const answerPath = resource + '/gates/' + parked.pendingHumanTaskId + '/answer';
  const approval = { answer: { decision: 'approve' } };
  expect((await off(answerPath, 'POST', approval)).status).toBe(501);
  expect((await api(other)(answerPath, 'POST', approval)).status).toBe(403);
  expect((await call(answerPath, 'POST', approval)).status).toBe(200);
  expect(await step()).toEqual({ state: 'SUCCEEDED' });
  expect((await call(resource)).body.intent.status).toBe('SUCCEEDED');
});

it('rejects unauthorized projects and forged release settings on direct creation', async () => {
  const { projectId } = await space();
  const path = '/projects/' + projectId + '/intents';
  const input = { scope: 'bugfix', prompt: 'work', methodologyReleaseId: release.releaseId };
  expect((await api(other)(path, 'POST', input)).status).toBe(403);
  expect((await api(owner)(path, 'POST', { ...input, workflowId: 'forged' })).status).toBe(400);
  expect(
    (await api(owner)(path, 'POST', { ...input, methodologyReleaseId: 'not-registered' })).status,
  ).toBe(404);
  expect(await api(owner)(path, 'POST', input)).toMatchObject({
    status: 201,
    body: { status: 'DRAFT', executionEnabled: true },
  });
});

it('joins API, outbox, activity and worker dispatch across cold hosts without changing the signal or dispatch', async ({
  onTestFinished,
}) => {
  const c = await localCollector(onTestFinished);
  const { request } = await prepared();
  const { projectId, intentId, userId } = request;
  await connect(userId);
  const call = api(userId, true, platform, c.host('api'));
  const result = await call(
    '/projects/' + projectId + '/intents/' + intentId + '/start',
    'POST',
    request.input,
  );
  expect(result.status).toBe(200);
  expect(JSON.stringify(result)).not.toContain('traceparent');
  const meta = await platform.execution.getExecution(intentId);
  const scope = {
    projectId,
    intentId,
    orchestratorRunId: meta.orchestratorRunId,
    route: intentLaunch.route,
  };
  const pending = (route) => platform.outbox.pending({ executionId: intentId, intentRoute: route });
  expect(await pending('other')).toEqual({ depth: 0, oldestSeconds: 0 });
  expect((await pending(scope.route)).depth).toBe(1);
  const signal = vi.fn(async () => ({ accepted: true }));
  await deliverWorkflowSignals({
    outbox: platform.outbox,
    executionId: intentId,
    workflow: { intentRoute: scope.route, signal },
    telemetry: c.host('relay'),
  });
  expect(signal).toHaveBeenCalledOnce();
  expect(await pending(scope.route)).toEqual({ depth: 0, oldestSeconds: 0 });
  expect(JSON.stringify(signal.mock.calls)).not.toContain('traceparent');
  const profile = randomUUID();
  const dispatch = vi.fn((input) => controller.workers.accept(input, profile));
  for (let i = 0; i < 2; i++)
    await c
      .host('controller')
      .run('intent.step', () =>
        controller.step(scope, { activities: platform.controllerActivities, dispatch }),
      );
  expect(dispatch).toHaveBeenCalledOnce();
  expect(JSON.stringify(dispatch.mock.calls)).not.toContain('traceparent');
  await pool.query(
    "UPDATE process_records SET data=jsonb_set(data,'{issuedAt}',to_jsonb((now()-interval '3 minutes')::text)) WHERE execution_id=$1 AND starts_with(record_key,'INTENT_JOB#')",
    [intentId],
  );
  const ready = await controller.workers.pending(profile);
  expect(ready.depth).toBe(1);
  expect(ready.oldestSeconds).toBeGreaterThanOrEqual(179);
  expect(await controller.workers.pending(randomUUID())).toEqual({ depth: 0, oldestSeconds: 0 });
  const ticket = await controller.workers.claim(profile);
  expect(await controller.workers.pending(profile)).toEqual({ depth: 0, oldestSeconds: 0 });
  expect(ticket.traceparent).toMatch(/^00-[a-f0-9]{32}-[a-f0-9]{16}-01$/);
  const sample = {
    executionId: intentId,
    requestId: randomUUID(),
    recordedAt: new Date().toISOString(),
    samples: [{ metrics: { tokensInput: 47, tokensOutput: 9 }, measured: true }],
  };
  const { ownership } = dispatch.mock.calls[0][0];
  await c.host('gateway').run(
    'worker.engine',
    async () => {
      const usage = { ...sample, stageInstanceId: ownership.stageInstanceId, ownership };
      await platform.execution.recordStageUsage(usage);
      await platform.execution.recordStageUsage(usage);
    },
    { parent: ticket.traceparent },
  );
  await c.shutdown();
  const startSpan = c.spans().find((s) => s.name === 'api.start');
  const spans = c.spans().filter((s) => s.traceId === startSpan.traceId);
  expect(spans.map((s) => s.name).toSorted()).toEqual([
    'api.start',
    'intent.dispatch',
    'intent.step',
    'intent.step',
    'worker.engine',
    'workflow.signal',
  ]);
  expect(spans.find((s) => s.name === 'workflow.signal').parentSpanId).toBe(startSpan.spanId);
  expect(spans.find((s) => s.name === 'worker.engine').parentSpanId).toBe(
    spans.find((s) => s.name === 'intent.dispatch').spanId,
  );
  const usage = c.metrics().find((m) => m.name === 'aidlc_model_usage');
  expect(usage.sum.dataPoints.map((p) => p.asDouble).toSorted((a, b) => a - b)).toEqual([9, 47]);
  for (const value of [
    projectId,
    intentId,
    userId,
    scope.orchestratorRunId,
    ticket.grantId,
    ownership.stageCallbackId,
  ])
    expect(JSON.stringify(c.batches)).not.toContain(value);
});

async function hostedRun(twoStages = false, parallel = false, options) {
  const { request, signals } = await prepared(twoStages, parallel, options);
  const { userId, projectId, intentId } = request;
  const repos = options?.repos ?? (options?.gitRepo ? [{ url: options.gitRepo }] : []);
  for (const [index, { url }] of repos.entries())
    approvedRepos.push({
      projectId,
      repo: url,
      baseBranch: 'stable',
      repositoryId: 54 + index,
      installationId: 21,
    });
  await connect(userId);
  const call = api(userId, true, platform, options?.telemetry);
  const resource = '/projects/' + projectId + '/intents/' + intentId;
  const start = await call(resource + '/start', 'POST', request.input);
  expect(start.status).toBe(200);
  const { runVersion } = start.body.hostedCopilot;
  expect(runVersion).toMatch(/^[a-f0-9]{64}$/);
  const meta = await platform.execution.getExecution(intentId);
  const scope = {
    projectId,
    intentId,
    orchestratorRunId: meta.orchestratorRunId,
    route: intentLaunch.route,
  };
  const dispatch = vi.fn(async () => ({ accepted: true }));
  const step = () =>
    controller.step(scope, { activities: platform.controllerActivities, dispatch });
  const post = (part, input = {}, as = call) =>
    as(resource + '/' + part, 'POST', { ifRunVersion: runVersion, ...input });
  const worker = () => {
    const { stage, ownership } = dispatch.mock.calls.at(-1)[0];
    return { executionId: intentId, stageInstanceId: stage.stageInstanceId, ownership };
  };
  const complete = async (state = 'SUCCEEDED') => {
    const { stageInstanceId, ownership } = worker();
    await platform.execution.updateStageState({ ...worker(), state });
    await controller.completeStage(scope, {
      state,
      stageInstanceId,
      stageCallbackId: ownership.stageCallbackId,
    });
    return step();
  };
  return {
    call,
    post,
    resource,
    scope,
    step,
    worker,
    complete,
    signals,
    runVersion,
    dispatch,
    userId,
  };
}

const structuredQuestions = JSON.stringify([
  { text: 'Colour?', type: 'single', options: [{ label: 'Green' }, { label: 'Blue' }] },
  { text: 'Features?', type: 'multi', options: [{ label: 'Offline' }] },
]);
const questionDraft = (freeText) => ({
  answers: [{ selectedOptions: [1] }, { selectedOptions: [], freeText }],
  agentNote: 'Shared note',
});
function editorFor(f, humanTaskId) {
  const path = f.resource + '/gates/' + humanTaskId;
  const save = (input, as = f.call) => as(path + '/draft', 'PUT', input);
  const read = () => platform.execution.getHumanTask(f.scope.intentId, humanTaskId);
  return { ...f, save, read, path, humanTaskId };
}

async function openReview() {
  const f = await hostedRun();
  await f.step();
  await f.step();
  expect(await f.complete()).toEqual({ state: 'WAITING' });
  const { pendingHumanTaskId } = await platform.execution.getExecution(f.scope.intentId);
  return editorFor(f, pendingHumanTaskId);
}

async function openQuestion() {
  const f = await hostedRun();
  await f.step();
  await f.step();
  const { humanTaskId } = await platform.execution.createHumanTask({
    ...f.worker(),
    kind: 'question',
    questions: structuredQuestions,
  });
  return editorFor(f, humanTaskId);
}

it('fences edits and verification between approval and atomic receipt consumption', async () => {
  const f = await hostedRun();
  await f.step();
  await f.step();
  const doc = await platform.knowledge.createArtifact(
    f.scope,
    artifact('draft', f.worker().stageInstanceId),
  );
  expect(await f.complete()).toEqual({ state: 'WAITING' });
  const { pendingHumanTaskId } = await platform.execution.getExecution(f.scope.intentId);
  const review = editorFor(f, pendingHumanTaskId);
  expect(
    (await f.call(review.path + '/answer', 'POST', { answer: { decision: 'approve' } })).status,
  ).toBe(200);
  const path = f.resource + '/artifacts/' + encodeURIComponent(doc.logicalKey);
  const edit = {
    content: '# Updated',
    ifEditRevision: null,
    collaborationEpoch: doc.collaborationEpoch,
  };
  const conflict = { status: 409, body: { code: 'gate_resume_pending' } };
  expect(await api(owner)(path + '/content', 'PUT', edit)).toMatchObject(conflict);
  expect(await api(owner)(path + '/verify', 'POST', { note: 'Reviewed' })).toMatchObject(conflict);
  expect(await f.step()).toEqual({ state: 'SUCCEEDED' });
  expect(await f.step()).toEqual({ state: 'SUCCEEDED' });
  expect(await platform.execution.listReceipts(f.scope.intentId)).toMatchObject([
    { kind: 'stage-approval', humanTaskId: pendingHumanTaskId },
  ]);
});

it.each([false, true])(
  'fails recoverably on stale approved evidence (previously consumed %s)',
  async (consumed) => {
    const f = await openReview();
    const { intentId, projectId, orchestratorRunId } = f.scope;
    expect(
      (await f.call(f.path + '/answer', 'POST', { answer: { decision: 'approve' } })).status,
    ).toBe(200);
    const { stageInstanceId } = f.worker();
    if (consumed)
      await platform.controllerActivities.resumeHumanTask({
        projectId,
        intentId,
        executionId: intentId,
        orchestratorRunId,
        stageInstanceId,
        humanTaskId: f.humanTaskId,
      });
    await platform.knowledge.createArtifact(f.scope, artifact('late', stageInstanceId));
    expect(await f.step()).toEqual({ state: 'FAILED' });
    expect(await f.step()).toEqual({ state: 'FAILED' });
    expect(Boolean((await f.read()).callbackConsumedAt)).toBe(consumed);
    expect(await platform.execution.listReceipts(intentId)).toHaveLength(0);
    expect((await f.post('cancel')).status).toBe(200);
  },
);

it('backs up only pending review text without deciding, sending guidance or waking a worker', async () => {
  const f = await openReview();
  const detail = async () =>
    (await f.call(f.resource)).body.gates.find((g) => g.humanTaskId === f.humanTaskId);
  const signals = await f.signals();
  expect(await detail()).toMatchObject({ draftFeedback: null, status: 'pending' });
  const input = { feedback: 'First draft' };
  expect((await f.save(input, api(other))).status).toBe(403);
  expect((await f.save(input, api(f.userId, false))).status).toBe(501);
  expect((await f.save(input)).body).toMatchObject({ draftFeedback: input.feedback, answer: null });
  for (const invalid of [
    { feedback: null },
    { feedback: ['text'] },
    { feedback: 'x\0y' },
    { feedback: '\ud800' },
    { feedback: '€'.repeat(22000) },
    { ...input, decision: 'approve' },
    { ...input, attachmentIds: [] },
  ])
    expect((await f.save(invalid)).status).toBe(400);
  expect((await f.save(questionDraft('wrong editor'))).status).toBe(409);
  expect((await detail()).draftFeedback).toBe(input.feedback);
  expect((await f.save({ feedback: '' }, api(owner))).status).toBe(200);
  expect(await f.read()).toMatchObject({
    draftFeedback: '',
    draftSavedBy: owner,
    status: 'pending',
  });
  expect((await detail()).draftFeedback).toBe('');
  expect(await f.signals()).toEqual(signals);
  const answer = { decision: 'request-changes', feedback: 'Submitted revision' };
  const [submitted, late] = await Promise.all([
    f.call(f.path + '/answer', 'POST', { status: 'rejected', answer }),
    f.save({ feedback: 'Racing edit' }),
  ]);
  expect(submitted.status).toBe(200);
  expect([200, 409]).toContain(late.status);
  expect((await f.save(input)).status).toBe(409);
  const final = await f.read();
  expect(final.answer).toEqual(answer);
  expect(final).not.toHaveProperty('draftFeedback');
  expect(final).not.toHaveProperty('draftSavedBy');
  expect(await detail()).not.toHaveProperty('draftFeedback');
  expect((await f.signals()).filter((s) => s.signal_name === 'human-task-answered')).toHaveLength(
    1,
  );
});

it('reopens the same feedback after listener recovery and fences a replaced stage callback', async () => {
  const f = await openReview();
  const { intentId } = f.scope;
  const access = createCollaborationAccess(platform, { secret: randomUUID() });
  const target = {
    docName: 'intent-review-' + intentId + '-' + f.humanTaskId,
    scope: 'intent:' + intentId,
    sub: f.userId,
  };
  const input = { feedback: 'Clarify the assumptions' };
  expect((await f.save(input)).status).toBe(200);
  expect((await f.post('recover')).status).toBe(202);
  expect(await f.step()).toEqual({ state: 'WAITING' });
  expect(f.dispatch).toHaveBeenCalledTimes(1);
  expect((await access.lookup(target)).write).toBe(true);
  expect(await f.read()).toMatchObject({ status: 'pending', draftFeedback: input.feedback });
  await pool.query(
    'UPDATE process_records SET data=data || $3::jsonb WHERE execution_id=$1 AND record_key=$2',
    [intentId, 'STAGE#' + f.worker().stageInstanceId, { stageCallbackId: randomUUID() }],
  );
  expect((await access.lookup(target)).read).toBe(false);
  expect((await f.save({ feedback: 'Wrong callback' })).status).toBe(409);
  expect((await f.read()).draftFeedback).toBe(input.feedback);
});

it('discards a cancelled review and rejects late feedback even from its author', async () => {
  const f = await openReview();
  const input = { feedback: 'Still deciding' };
  expect((await f.save(input)).status).toBe(200);
  expect((await f.post('cancel')).status).toBe(200);
  expect((await f.save(input)).status).toBe(409);
  expect(await f.read()).not.toHaveProperty('draftFeedback');
  expect(await f.read()).toMatchObject({ status: 'superseded' });
});

it('restores a shared question draft without answering, steering or waking the worker', async () => {
  const f = await openQuestion();
  const input = questionDraft('first');
  const before = await f.signals();
  expect((await f.save(input, api(f.userId, false))).status).toBe(501);
  expect((await f.save(input, api(other))).status).toBe(403);
  expect((await f.save(input)).body).toMatchObject({
    status: 'pending',
    draftAnswer: input,
    answer: null,
  });
  expect((await f.save(questionDraft('second'), api(owner))).status).toBe(200);
  const detail = await api(f.userId)(f.resource);
  expect(detail.body.gates).toContainEqual(
    expect.objectContaining({ humanTaskId: f.humanTaskId, draftAnswer: questionDraft('second') }),
  );
  expect(await f.signals()).toEqual(before);
  expect(await f.read()).toMatchObject({
    draftSavedBy: owner,
    draftAnswer: questionDraft('second'),
    status: 'pending',
  });
  const [answer, racing] = await Promise.all([
    f.call(f.path + '/answer', 'POST', { answer: { answers: input.answers } }),
    f.save(questionDraft('late')),
  ]);
  expect(answer).toMatchObject({ status: 200, body: { draftAnswer: null, status: 'answered' } });
  expect([200, 409]).toContain(racing.status);
  expect((await f.save(input)).status).toBe(409);
  const saved = await f.read();
  expect(saved.answer).toEqual({ answers: input.answers });
  expect(saved).not.toHaveProperty('draftAnswer');
  expect(saved).not.toHaveProperty('draftSavedBy');
  expect((await f.signals()).filter((s) => s.signal_name === 'human-task-answered')).toHaveLength(
    1,
  );
});

it('keeps invalid drafts and retired attempts out of the question record', async () => {
  const f = await openQuestion();
  const input = questionDraft('saved');
  expect((await f.save(input)).status).toBe(200);
  for (const invalid of [
    { answers: [] },
    { ...input, agentNote: 'x'.repeat(20001) },
    questionDraft('x'.repeat(20001)),
    questionDraft('invalid\0text'),
    { ...input, answeredBy: other },
    { ...input, attachmentIds: [] },
    ...[[0, 1], [0, 0], [2], [-1]].map((selectedOptions) => ({
      answers: [{ selectedOptions }, input.answers[1]],
    })),
  ])
    expect((await f.save(invalid)).status).toBe(400);
  expect((await f.read()).draftAnswer).toEqual(input);
  expect((await f.post('cancel')).status).toBe(200);
  expect((await f.save(input)).status).toBe(409);
  expect(await f.read()).not.toHaveProperty('draftAnswer');
  const docName = 'intent-sq-' + f.scope.intentId + '-' + f.humanTaskId;
  expect(
    (await pool.query('SELECT data FROM document_leases WHERE document_id=$1', [docName])).rows[0]
      .data.deletedAt,
  ).toBeTruthy();
});

it('requires the current question attempt and still fences older gates by callback', async () => {
  const f = await openQuestion();
  const { intentId } = f.scope;
  const { stageInstanceId } = f.worker();
  const access = createCollaborationAccess(platform, { secret: randomUUID() });
  const target = {
    docName: 'intent-sq-' + intentId + '-' + f.humanTaskId,
    scope: 'intent:' + intentId,
    sub: f.userId,
  };
  const patchStage = (fields) =>
    pool.query(
      'UPDATE process_records SET data=data || $3::jsonb WHERE execution_id=$1 AND record_key=$2',
      [intentId, 'STAGE#' + stageInstanceId, fields],
    );
  const { attempt } = await platform.execution.getStage(intentId, stageInstanceId);
  expect((await f.read()).stageAttempt).toBe(attempt);
  await patchStage({ attempt: attempt + 1 });
  expect((await f.save(questionDraft('stale attempt'))).status).toBe(409);
  expect((await access.lookup(target)).read).toBe(false);

  await patchStage({ attempt });
  await pool.query(
    "UPDATE process_records SET data=data-'stageAttempt' WHERE execution_id=$1 AND record_key=$2",
    [intentId, 'HUMAN#' + f.humanTaskId],
  );
  const saved = questionDraft('existing callback');
  expect((await f.save(saved)).status).toBe(200);
  expect((await access.lookup(target)).write).toBe(true);
  await patchStage({ stageCallbackId: randomUUID() });
  expect((await f.save(questionDraft('stale callback'))).status).toBe(409);
  expect((await access.lookup(target)).read).toBe(false);
  expect((await f.read()).draftAnswer).toEqual(saved);
});

it.for(['question', 'review'])(
  'permits %s edits by a contributor while reserving submission for a decision maker',
  async (kind) => {
    const review = kind === 'review';
    const f = await (review ? openReview() : openQuestion());
    const { projectId } = f.scope;
    await platform.membership.setStageRoleOverride({
      spaceId: projectId,
      actorId: owner,
      override: true,
    });
    const placements = [
      {
        stageId: f.dispatch.mock.calls[0][0].stage.stageId,
        permissions: { decisionMakerRoles: ['product-owner'], contributorRoles: ['developer'] },
      },
    ];
    const workflow = { placements, cedarPolicies: generateStagePolicies(placements) };
    let effectiveRoles = ['developer'];
    const library = { loadLibrary: async () => ({ workflow }) };
    const roles = {
      members: async () => [
        { userId: owner, membershipRole: 'owner', effectiveRoles: ['product-owner'] },
        { userId: f.userId, membershipRole: 'member', effectiveRoles },
      ],
    };
    const execution = createPostgresExecutionRepository(pool, {
      binding: platform.binding,
      intentLaunch,
      library,
      roles,
    });
    const service = { ...platform, execution, library, roles };
    service.authorization = createPlatformAuthorization(service);
    const as = api(f.userId, true, service);
    const access = createCollaborationAccess(service, { secret: randomUUID() });
    const room = () =>
      access.lookup({
        docName:
          'intent-' + (review ? 'review' : 'sq') + '-' + f.scope.intentId + '-' + f.humanTaskId,
        scope: 'intent:' + f.scope.intentId,
        sub: f.userId,
      });
    expect(await room()).toMatchObject({ read: true, write: true });
    const input = review ? { feedback: 'partial' } : questionDraft('partial');
    const decision = review
      ? { status: 'rejected', answer: { decision: 'request-changes', ...input } }
      : { answer: 'final' };
    expect((await f.save(input, as)).status).toBe(200);
    expect((await as(f.path + '/answer', 'POST', decision)).status).toBe(403);
    effectiveRoles = [];
    expect(await room()).toMatchObject({ read: true, write: false });
    expect(
      (await f.save(review ? { feedback: 'denied' } : questionDraft('denied'), as)).status,
    ).toBe(403);
    expect(await f.read()).toMatchObject(
      review ? { draftFeedback: 'partial' } : { draftAnswer: input },
    );
  },
);

it('cancels only the displayed hosted run and fences pending and late work', async () => {
  const f = await hostedRun();
  expect((await f.post('cancel', {}, api(f.userId, false))).status).toBe(501);
  expect((await f.post('cancel', {}, api(other))).status).toBe(403);
  expect((await f.post('cancel', { ifRunVersion: 'stale' })).status).toBe(409);
  expect((await f.post('cancel', { actor: owner })).status).toBe(400);
  await f.step();
  await f.step();
  expect((await f.post('cancel')).status).toBe(409);
  const task = await platform.execution.createHumanTask({
    ...f.worker(),
    kind: 'question',
    prompt: 'Which choice?',
  });
  const cancelled = await Promise.all([f.post('cancel'), f.post('cancel')]);
  for (const result of cancelled)
    expect(result).toMatchObject({
      status: 200,
      body: { status: 'CANCELLED', pendingHumanTaskId: null },
    });
  expect((await f.signals()).filter((s) => s.signal_name === 'intent-cancelled')).toHaveLength(1);
  const history = await platform.execution.getExecutionRecords(f.scope.intentId);
  expect(history.humanTasks[0]).toMatchObject({
    humanTaskId: task.humanTaskId,
    status: 'superseded',
  });
  expect(history.events.filter((e) => e.eventType === 'v2.execution.cancelled')).toMatchObject([
    { actor: f.userId },
  ]);
  await expect(
    platform.execution.updateStageState({ ...f.worker(), state: 'SUCCEEDED' }),
  ).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
  expect(await f.step()).toEqual({ state: 'CANCELLED' });
});

it('requires decisions for every reached stage a rewind will replace', async () => {
  const f = await hostedRun(true);
  await f.step();
  await f.step();
  await f.complete();
  await f.step();
  await f.complete();
  const { projectId, intentId } = f.scope;
  const { userId, runVersion: ifRunVersion } = f;
  await platform.membership.setStageRoleOverride({
    spaceId: projectId,
    actorId: owner,
    override: true,
  });
  const placements = f.dispatch.mock.calls.map(([{ stage }], i) => ({
    stageId: stage.stageId,
    permissions: { decisionMakerRoles: [i ? 'product-owner' : 'developer'], contributorRoles: [] },
  }));
  const workflow = { placements, cedarPolicies: generateStagePolicies(placements) };
  const { intentWorkflow } = createPostgresExecutionRepository(pool, {
    binding: platform.binding,
    intentLaunch,
    library: { loadLibrary: async () => ({ workflow }) },
    roles: {
      members: async () => [
        { userId: owner, membershipRole: 'owner', effectiveRoles: ['product-owner'] },
        { userId, membershipRole: 'member', effectiveRoles: ['developer'] },
      ],
    },
  });
  const request = { projectId, intentId, userId, input: { ifRunVersion } };
  for (const action of ['cancel', 'recover', 'rewind']) {
    const input =
      action === 'rewind' ? { ifRunVersion, fromStageId: placements[0].stageId } : request.input;
    await expect(intentWorkflow.lifecycle[action]({ ...request, input })).rejects.toMatchObject({
      code: 'STAGE_PERMISSION_DENIED',
    });
  }
  expect((await platform.execution.getExecution(intentId)).status).toBe('WAITING');
});

it('rechecks access after loading the pinned decision policy without holding a membership lock', async () => {
  const f = await hostedRun();
  const { projectId, intentId } = f.scope;
  const { userId, runVersion: ifRunVersion } = f;
  const { intentWorkflow } = createPostgresExecutionRepository(pool, {
    binding: platform.binding,
    intentLaunch,
    library: {
      async loadLibrary(selection) {
        const resolved = await platform.library.loadLibrary(selection);
        await platform.membership.change({
          spaceId: projectId,
          userId,
          actorId: owner,
          role: null,
          before: await platform.membership.get(projectId, userId),
          action: 'member-removed',
        });
        return resolved;
      },
    },
  });
  await expect(
    intentWorkflow.lifecycle.cancel({ projectId, intentId, userId, input: { ifRunVersion } }),
  ).rejects.toMatchObject({ code: 'SPACE_FORBIDDEN' });
  expect((await platform.execution.getExecution(intentId)).status).toBe('CREATED');
  expect(await f.signals()).toHaveLength(1);
});

it('closes a failed hosted attempt or cancels an undelivered start', async () => {
  const failed = await hostedRun();
  await failed.step();
  await failed.step();
  expect(await failed.complete('FAILED')).toEqual({ state: 'FAILED' });
  expect((await failed.post('cancel')).body.status).toBe('CANCELLED');
  const fresh = await hostedRun();
  expect((await fresh.post('cancel')).body.status).toBe('CANCELLED');
  expect(await fresh.step()).toEqual({ state: 'CANCELLED' });
  expect(fresh.dispatch).not.toHaveBeenCalled();
});

it('leaves a live outbox lease with its relay and retires a recovery overtaken by cancellation', async () => {
  const f = await hostedRun();
  const { intentId: executionId, route } = f.scope;
  const [delivery] = await platform.outbox.claim({ executionId, intentRoute: route });
  expect((await f.post('recover')).status).toBe(409);
  await platform.outbox.acknowledge(delivery);
  expect((await f.post('recover')).status).toBe(202);
  expect((await f.post('cancel')).status).toBe(200);
  const client = { taskHubName: taskHub.name, getStatus: vi.fn(), startNew: vi.fn() };
  const workflow = createIntentClient({ client, taskHub, intent: controller });
  expect(await deliverWorkflowSignals({ outbox: platform.outbox, workflow, executionId })).toEqual({
    delivered: 2,
  });
  expect(client.startNew).not.toHaveBeenCalled();
  expect((await f.signals()).filter((s) => s.signal_name === 'intent-start')).toHaveLength(1);
});

it('recovers a failed listener from the committed cursor without another worker or new run', async () => {
  const f = await hostedRun();
  const { intentId } = f.scope;
  let status;
  const client = {
    taskHubName: taskHub.name,
    getStatus: async () => status,
    startNew: vi.fn(async (name, { instanceId, input }) => {
      status = { name, instanceId, input, runtimeStatus: 'Running' };
      return instanceId;
    }),
  };
  const workflow = createIntentClient({ client, taskHub, intent: controller });
  const relay = () =>
    deliverWorkflowSignals({ outbox: platform.outbox, workflow, executionId: intentId });
  expect(await relay()).toEqual({ delivered: 1 });
  await f.step();
  await f.step();
  const meta = await platform.execution.getExecution(intentId);
  const before = await platform.execution.getStage(intentId, f.worker().stageInstanceId);
  status.runtimeStatus = 'Failed';
  expect((await f.post('recover', {}, api(other))).status).toBe(403);
  expect((await f.post('recover', { ifRunVersion: 'outdated' })).status).toBe(409);
  expect((await f.post('recover', { runId: 'other' })).status).toBe(400);
  const requests = await Promise.all([f.post('recover'), f.post('recover')]);
  expect(requests.map((r) => r.status)).toEqual([202, 202]);
  expect(await relay()).toEqual({ delivered: 1 });
  expect(await relay()).toEqual({ delivered: 0 });
  expect(client.startNew.mock.calls[1]).toEqual(client.startNew.mock.calls[0]);
  expect(await f.step()).toEqual({ state: 'WAITING' });
  expect(f.dispatch).toHaveBeenCalledOnce();
  expect(await platform.execution.getStage(intentId, before.stageInstanceId)).toEqual(before);
  expect(await platform.execution.getExecution(intentId)).toEqual(meta);
  expect(
    (await platform.execution.getExecutionRecords(intentId)).events.filter(
      (e) => e.eventType === 'v2.execution.recovery-requested',
    ),
  ).toHaveLength(1);
  await f.complete('FAILED');
  expect((await f.post('recover')).status).toBe(409);
});

it('counts one gate wait and one admitted run duration through retries and terminal observations', async ({
  onTestFinished,
}) => {
  const collector = await localCollector(onTestFinished);
  const telemetry = collector.host('aidlc-api');
  const controllerHost = collector.host('aidlc-intent-controller');
  const f = await hostedRun(false, false, { telemetry });
  const step = () => controllerHost.run('intent.step', f.step);
  await step();
  await step();
  await f.complete();
  const gate = (await f.call(f.resource)).body.intent.pendingHumanTaskId;
  const path = f.resource + '/gates/' + gate + '/answer';
  const answer = { answer: { decision: 'approve' } };
  expect((await f.call(path, 'POST', answer)).status).toBe(200);
  await f.call(path, 'POST', answer);
  expect(await step()).toEqual({ state: 'SUCCEEDED' });
  expect(await step()).toEqual({ state: 'SUCCEEDED' });
  await collector.shutdown();
  expect(collector.histogram('aidlc_gate_wait')).toEqual([
    expect.objectContaining({ gate_kind: 'validation', count: 1 }),
  ]);
  expect(collector.histogram('aidlc_intent_duration')).toEqual([
    expect.objectContaining({ outcome: 'succeeded', count: 1 }),
  ]);
  expect(collector.histogram('aidlc_intent_duration')[0].sum).toBeGreaterThanOrEqual(
    collector.histogram('aidlc_gate_wait')[0].sum,
  );
});

it('keeps authorized recovery, rewind and cancellation on the original trace across new run IDs', async ({
  onTestFinished,
}) => {
  const c = await localCollector(onTestFinished);
  const telemetry = c.host('api');
  const f = await hostedRun(false, false, { telemetry });
  expect((await f.post('recover', {}, api(other, true, platform, telemetry))).status).toBe(403);
  expect((await f.post('recover')).status).toBe(202);
  await f.step();
  await f.step();
  const fromStageId = f.dispatch.mock.calls[0][0].stage.stageId;
  await f.complete();
  const rewind = await f.post('rewind', { fromStageId });
  expect(rewind.status).toBe(202);
  const ifRunVersion = rewind.body.intent.hostedCopilot.runVersion;
  expect(ifRunVersion).not.toEqual(f.runVersion);
  expect((await f.post('cancel', { ifRunVersion })).status).toBe(200);
  await c.shutdown();
  expect(c.histogram('aidlc_intent_duration')).toEqual([
    expect.objectContaining({ outcome: 'cancelled', count: 1 }),
  ]);
  const [startSpan, denied, recovery, restart, cancel] = c.spans();
  expect(denied.traceId).not.toBe(startSpan.traceId);
  expect(recovery).toMatchObject({
    name: 'api.recover',
    traceId: startSpan.traceId,
    parentSpanId: startSpan.spanId,
  });
  expect(restart).toMatchObject({
    name: 'api.rewind',
    traceId: startSpan.traceId,
    parentSpanId: startSpan.spanId,
  });
  expect(cancel).toMatchObject({
    name: 'api.cancel',
    traceId: startSpan.traceId,
    parentSpanId: restart.spanId,
  });
});

it('rewinds once, archives only affected work and rejects stale requests and callbacks', async () => {
  const f = await hostedRun(true);
  const { intentId } = f.scope;
  await f.step();
  await f.step();
  const first = f.worker();
  const firstStage = f.dispatch.mock.calls[0][0].stage;
  await platform.knowledge.createArtifact(f.scope, artifact('kept', first.stageInstanceId));
  expect((await f.post('rewind', { fromStageId: firstStage.stageId })).status).toBe(409);
  await f.complete();
  await f.step();
  const last = f.worker();
  const prior = await platform.execution.getStage(intentId, first.stageInstanceId);
  const fromStageId = f.dispatch.mock.calls.at(-1)[0].stage.stageId;
  await platform.knowledge.createArtifact(f.scope, artifact('replaced', last.stageInstanceId));
  await f.complete();
  const parked = await platform.execution.getExecution(intentId);
  expect(parked.status).toBe('WAITING');
  const input = { fromStageId, guidance: 'Revise the design' };
  expect((await f.post('rewind', input, api(other))).status).toBe(403);
  expect((await f.post('rewind', { fromStageId: 'unplanned' })).status).toBe(400);
  expect((await f.post('rewind', { ...input, callback: 'injected' })).status).toBe(400);
  const results = await Promise.all([f.post('rewind', input), f.post('rewind', input)]);
  expect(results.map((r) => r.status).toSorted()).toEqual([202, 409]);
  const response = results.find((r) => r.status === 202).body;
  expect(response.intent).toMatchObject({ status: 'CREATED', rewindFromStageId: fromStageId });
  expect(response.intent.hostedCopilot.runVersion).not.toBe(f.runVersion);
  expect(response.intent).not.toHaveProperty('orchestratorRunId');
  expect(response.steering).toMatchObject({
    kind: 'rewind',
    targetStageId: fromStageId,
    message: input.guidance,
  });
  expect((await f.post('cancel')).status).toBe(409);
  expect((await f.post('recover')).status).toBe(409);
  expect(await f.step()).toEqual({ state: 'SUPERSEDED' });
  const next = await platform.execution.getExecution(intentId);
  expect(next.methodologyRelease).toEqual(parked.methodologyRelease);
  expect(next.orchestratorRunId).not.toEqual(parked.orchestratorRunId);
  expect(await platform.execution.getStage(intentId, first.stageInstanceId)).toEqual(prior);
  expect(await platform.execution.getStage(intentId, last.stageInstanceId)).toMatchObject({
    state: 'PENDING',
    attempt: 1,
    cliSessionId: null,
    stageCallbackId: null,
  });
  expect(await platform.execution.getHumanTask(intentId, parked.pendingHumanTaskId)).toMatchObject({
    status: 'superseded',
  });
  const heads = await platform.knowledge.readArtifactHeads(f.scope, { withContent: false });
  expect(heads.map((h) => h.id)).toEqual(['kept']);
  expect(
    (await pool.query('SELECT 1 FROM artifact_checkpoints WHERE intent_id=$1', [intentId]))
      .rowCount,
  ).toBe(1);
  const scope = { ...f.scope, orchestratorRunId: next.orchestratorRunId };
  const step = () =>
    controller.step(scope, { activities: platform.controllerActivities, dispatch: f.dispatch });
  await step();
  await step();
  expect(f.worker().stageInstanceId).toBe(last.stageInstanceId);
  expect(f.worker().ownership.stageCallbackId).not.toBe(last.ownership.stageCallbackId);
  await expect(
    platform.execution.updateStageState({ ...last, state: 'FAILED' }),
  ).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
  expect((await platform.execution.listPendingSteering(intentId)).map((s) => s.message)).toEqual([
    input.guidance,
  ]);
  expect((await f.signals()).filter((s) => s.signal_name === 'intent-start')).toHaveLength(2);
});

it('preserves the parked run during drain and requires the new starter’s own connection', async () => {
  const f = await hostedRun();
  await f.step();
  await f.step();
  await f.complete();
  const { intentId, projectId } = f.scope;
  const input = { fromStageId: f.dispatch.mock.calls[0][0].stage.stageId };
  const saved = await platform.execution.getExecution(intentId);
  const userId = await user();
  await platform.membership.change({
    spaceId: projectId,
    userId,
    actorId: owner,
    role: 'member',
    action: 'member-added',
  });
  const restart = () => f.post('rewind', input, api(userId));
  expect((await restart()).body.code).toBe('COPILOT_RECONNECT_REQUIRED');
  await connect(userId);
  await withIntentDrain(pool, async () => {
    expect((await restart()).body.code).toBe('INTENT_DRAINING');
  });
  expect(await platform.execution.getExecution(intentId)).toEqual(saved);
  expect((await platform.execution.getHumanTask(intentId, saved.pendingHumanTaskId)).status).toBe(
    'pending',
  );
  expect((await restart()).status).toBe(202);
  expect(await platform.execution.getExecution(intentId)).toMatchObject({
    startedBy: userId,
    credentialBinding: { userId },
    methodologyRelease: saved.methodologyRelease,
  });
});

function managedWork(f) {
  const profile = randomUUID();
  const { workers } = controller;
  const broker = createIntentCopilotAuthorization({
    pool,
    binding: platform.binding,
    oauthClientId: intentLaunch.oauthClientId,
  });
  f.dispatch.mockImplementation((input) => workers.accept(input, profile));
  const { intentId: executionId } = f.scope;
  async function work(state, expectedPrior) {
    const ticket = await workers.claim(profile);
    const { dispatch, checkpoint } = await workers.prepare(ticket);
    expect(checkpoint).toEqual(expectedPrior);
    expect(dispatch.resumeHumanTaskId).toBeNull();
    const claim = randomUUID();
    await workers.prepare(ticket, {
      challenge: 'f'.repeat(64),
      claimHash: createHash('sha256').update(claim).digest('hex'),
    });
    const { stageInstanceId, stageId } = dispatch.stage;
    const { ownership } = dispatch;
    const scope = {
      ...dispatch.scope,
      mode: 'stage',
      unitSlug: dispatch.stage.unitSlug ?? null,
      sectionIndex: dispatch.stage.sectionIndex ?? null,
      executionId,
      stageId,
      stageCallbackId: ticket.callback,
      policyDigest: gatewayPolicyDigest(dispatch.stage.policy),
      issuedAt: Math.floor(Date.parse(ticket.issuedAt) / 1000),
      expiresAt: Math.floor(Date.parse(ticket.deadline) / 1000),
      grantId: ticket.grantId,
    };
    if (scope.unitSlug) {
      await expect(
        broker.consumeInvocation(
          { scope: { ...scope, unitSlug: 'another' }, claim },
          1,
          Date.now() + 60000,
        ),
      ).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
      await expect(
        broker.consumeInvocation(
          { scope: { ...scope, sectionIndex: 2 }, claim },
          1,
          Date.now() + 60000,
        ),
      ).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
    }
    await broker.consumeInvocation({ scope, claim }, 1, Date.now() + 60000);
    const cliSessionId = randomUUID();
    const cli = 'copilot';
    await platform.execution.updateStageState({
      executionId,
      stageInstanceId,
      ownership,
      state,
      cliSessionId,
      cli,
    });
    const reservation = { sha256: 'a'.repeat(64), bytes: 123 };
    await workers.reserve(ticket, reservation);
    const saved = {
      ...reservation,
      ref: randomUUID(),
      dispatchId: dispatch.idempotencyKey,
      stageInstanceId,
      cliSessionId,
      cli,
    };
    await workers.complete(
      ticket,
      { state, stageInstanceId, stageCallbackId: ticket.callback },
      saved,
    );
    await workers.release(ticket, true);
    return saved;
  }
  return work;
}

it('admits bound GitHub lanes but rechecks the starter before accepting pinned source', async () => {
  const f = await hostedRun(true, true, { gitRepo: 'sample/allowed' });
  const { projectId, intentId } = f.scope;
  const meta = await platform.execution.getExecution(intentId);
  expect(meta.branch).toBe(intentGitBranch(f.scope));
  expect(meta.baseBranches).toEqual({ 'sample/allowed': 'stable' });
  f.dispatch.repository = vi.fn(async ({ kind, bindings }) => {
    expect(kind).toBe('pin');
    expect(bindings[0]).toMatchObject({ projectId, repositoryId: 54 });
    await platform.membership.change({
      spaceId: projectId,
      userId: f.userId,
      actorId: owner,
      role: null,
      before: await platform.membership.get(projectId, f.userId),
      action: 'member-removed',
    });
    return [{ repo: 'sample/allowed', sha: '1'.repeat(40), tree: '2'.repeat(40) }];
  });
  expect(await f.step()).toEqual({ state: 'FAILED' });
  expect(await f.step()).toEqual({ state: 'FAILED' });
  expect(f.dispatch.repository).toHaveBeenCalledOnce();
  expect(f.dispatch).not.toHaveBeenCalled();
});

it.each(['prepare', 'beforeWrite', 'ack', 'rejoin'])(
  'stops publication on lost starter authority at %s',
  async (point) => {
    const repos = ['sample/app', 'sample/library'].map((url, i) => ({
      url,
      role: i ? 'secondary' : 'primary',
      provider: 'github',
    }));
    const f = await hostedRun(true, false, { repos });
    const { projectId, intentId, orchestratorRunId } = f.scope;
    const membership = async (role) =>
      platform.membership.change({
        spaceId: projectId,
        userId: f.userId,
        actorId: owner,
        role,
        before: await platform.membership.get(projectId, f.userId),
        action: role ? 'member-added' : 'member-removed',
      });
    const work = managedWork(f);
    const pins = repos.map(({ url: repo }) => ({
      repo,
      sha: '1'.repeat(40),
      tree: '2'.repeat(40),
    }));
    const seed = { ref: randomUUID(), dispatchId: 'a'.repeat(64) };
    const writes = [];
    f.dispatch.repository = async (task, beforeWrite) => {
      if (task.kind === 'pin') return pins;
      if (task.kind === 'checkout') return seed;
      if (task.kind === 'prepare') return { ...task.pin, branch: task.branch, expected: null };
      if (task.kind !== 'publish') throw Error('Unexpected operation');
      if (point === 'beforeWrite' && writes.length === 1) await membership(null);
      await beforeWrite();
      writes.push(task.result.repo);
      if (point === 'ack') await membership(null);
      return task.result.sha;
    };
    for (let i = 0; i < 4; i++) await f.step();
    await work('SUCCEEDED', { ...seed, github: pins });
    await f.step();
    if (point === 'prepare' || point === 'rejoin') {
      await membership(null);
      if (point === 'rejoin') await membership('member');
    }
    let state;
    for (let i = 0; i < 5; i++) {
      ({ state } = await f.step());
      if (state !== 'RUNNING') break;
    }
    expect(state).toBe('FAILED');
    expect(await f.step()).toEqual({ state: 'FAILED' });
    const partial = point === 'ack' || point === 'beforeWrite';
    expect(writes).toEqual(partial ? ['sample/app'] : []);
    const { rows } = await pool.query(
      'SELECT data FROM process_records WHERE execution_id=$1 AND record_key=$2',
      [intentId, 'INTENT#' + orchestratorRunId],
    );
    const { pending } = rows[0].data.github;
    expect(pending.published).toBe(writes.length);
    expect(pending.prepared).toHaveLength(partial ? 2 : 0);
    expect(pending.checkpoint.ref).toBeTruthy();
    expect(f.dispatch).toHaveBeenCalledOnce();
    if (point === 'rejoin') {
      const fromStageId = f.dispatch.mock.calls[0][0].stage.stageId;
      expect((await f.post('rewind', { fromStageId })).status).toBe(202);
      expect(await f.step()).toEqual({ state: 'SUPERSEDED' });
    } else expect((await f.post('cancel', {}, api(owner))).status).toBe(200);
  },
);

it('exposes safe retry progress and fences a GitHub write overtaken by cancellation', async () => {
  const repo = 'sample/allowed';
  const f = await hostedRun(true, false, { gitRepo: repo });
  const work = managedWork(f);
  const pin = { repo, sha: 'a'.repeat(40), tree: 'b'.repeat(40) };
  const seed = { ref: randomUUID(), dispatchId: 'a'.repeat(64) };
  const secret = randomUUID();
  let cancel = false;
  const mutate = vi.fn();
  f.dispatch.repository = async (task, beforeWrite) => {
    if (task.kind === 'pin') return [pin];
    if (task.kind === 'checkout') return seed;
    if (task.kind === 'prepare') return { ...pin, branch: task.branch, expected: null };
    if (!cancel) throw new Error(secret);
    const result = await f.post('cancel');
    expect(result.status).toBe(200);
    await beforeWrite();
    mutate();
    return task.result.sha;
  };
  for (let i = 0; i < 4; i++) await f.step();
  await work('SUCCEEDED', { ...seed, github: [pin] });
  await f.step();
  await f.step();
  expect(await f.step()).toEqual({ state: 'WAITING' });
  const detail = (await f.call(f.resource, 'GET')).body;
  expect(detail.intent.hostedCopilot.gitRecovery).toEqual({
    operation: 'publish',
    repo,
    confirmed: 0,
    total: 1,
    canCancel: true,
  });
  expect(JSON.stringify(detail)).not.toContain(secret);
  expect((await f.post('recover')).status).toBe(202);
  cancel = true;
  expect(await f.step()).toEqual({ state: 'CANCELLED' });
  expect(mutate).not.toHaveBeenCalled();
  expect((await f.call(f.resource, 'GET')).body.intent.hostedCopilot.gitRecovery).toBeUndefined();
});

async function rewoundGitHubDelivery({ onTestFinished }) {
  const repo = 'sample/allowed';
  const f = await hostedRun(true, false, { gitRepo: repo });
  // Claims span every project on the route, including retries left by a failed test.
  onTestFinished(async () => {
    await pool.query(
      "DELETE FROM process_records WHERE execution_id=$1 AND starts_with(record_key,'DELIVERY#')",
      [f.scope.intentId],
    );
  });
  const work = managedWork(f);
  const source = { repo, sha: '1'.repeat(40), tree: '2'.repeat(40) };
  const head = { repo, sha: '3'.repeat(40), tree: '4'.repeat(40) };
  const seed = { ref: randomUUID(), dispatchId: '1'.repeat(64) };
  const branch = intentGitBranch(f.scope);
  const repository = vi.fn(async (task) => {
    if (task.kind === 'pin') return [source];
    if (task.kind === 'checkout') return seed;
    if (task.kind === 'prepare') return { ...head, branch: task.branch, expected: null };
    if (task.kind === 'publish') return task.result.sha;
    if (task.kind === 'verify') return task.prepared.map((item) => item.sha);
  });
  f.dispatch.repository = repository;
  const settle = async () => {
    for (let i = 0; i < 15; i++) {
      const { state } = await f.step();
      if (state !== 'RUNNING') return state;
    }
    throw new Error('Expected dispatch or terminal result');
  };
  expect(await settle()).toBe('WAITING');
  const upstream = await work('SUCCEEDED', { ...seed, github: [source] });
  expect(await settle()).toBe('WAITING');
  const retained = { ...upstream, github: [head] };
  await work('FAILED', retained);
  expect(await settle()).toBe('FAILED');
  const request = { fromStageId: f.dispatch.mock.calls.at(-1)[0].stage.stageId };
  const binding = approvedRepos.find((b) => b.projectId === f.scope.projectId);
  const index = approvedRepos.indexOf(binding);
  approvedRepos[index] = { ...binding, repositoryId: 98 };
  expect((await f.post('rewind', request)).status).toBe(409);
  approvedRepos[index] = binding;
  const rewind = await f.post('rewind', request);
  expect(rewind.status).toBe(202);
  const again = () =>
    f.post('rewind', { ...request, ifRunVersion: rewind.body.intent.hostedCopilot.runVersion });
  const meta = await platform.execution.getExecution(f.scope.intentId);
  f.scope.orchestratorRunId = meta.orchestratorRunId;
  expect(meta.branch).not.toBe(branch);
  expect(meta.branch).toBe(intentGitBranch(f.scope));
  expect(await settle()).toBe('WAITING');
  await work('SUCCEEDED', retained);
  expect(await settle()).toBe('WAITING');
  const gate = (await platform.execution.getExecution(f.scope.intentId)).pendingHumanTaskId;
  const answer = await f.call(f.resource + '/gates/' + gate + '/answer', 'POST', {
    answer: { decision: 'approve' },
  });
  expect(answer.status).toBe(200);
  expect(await settle()).toBe('SUCCEEDED');
  const calls = repository.mock.calls.map(([task]) => task);
  expect(calls.filter((t) => t.kind === 'pin')).toHaveLength(1);
  expect(calls.findLast((t) => t.kind === 'prepare')).toMatchObject({
    initial: head,
    branch: meta.branch,
  });
  const records = () => platform.execution.getExecutionRecords(f.scope.intentId);
  expect((await records()).deliveries).toHaveLength(1);
  const membership = async (role) =>
    platform.membership.change({
      spaceId: f.scope.projectId,
      userId: f.userId,
      actorId: owner,
      role,
      before: await platform.membership.get(f.scope.projectId, f.userId),
      action: role ? 'member-added' : 'member-removed',
    });
  return { f, repo, again, records, membership };
}

it.for(['rewind', 'revoke'])(
  'rewinds GitHub work without repinning and fences delivery on %s',
  async (mode, t) => {
    const { f, repo, again, records, membership } = await rewoundGitHubDelivery(t);
    let concurrent,
      allowed = false;
    const publish = vi.fn(async (target, row, beforeCreate) => {
      expect(target.projectId).toBe(f.scope.projectId);
      expect(row).toMatchObject({ repoId: repo, branch: intentGitBranch(f.scope) });
      if (mode === 'rewind') concurrent = await again();
      else await membership(null);
      await beforeCreate();
      allowed = true;
      throw new Error('private provider details');
    });
    const tick = () => controller.reconcileDelivery(f.scope.route, { publish });
    await withIntentDrain(pool, async () => {
      expect(await tick()).toBe('idle');
      expect(publish).not.toHaveBeenCalled();
    });
    expect(await tick()).toBe('retry');
    // Reconciliation catches provider errors, including a failed claim assertion.
    expect(publish.mock.settledResults[0]).toMatchObject({
      type: 'rejected',
      value:
        mode === 'rewind' ? { message: 'private provider details' } : { code: 'CONDITION_FAILED' },
    });
    expect(allowed).toBe(mode === 'rewind');
    const [saved] = (await records()).deliveries;
    expect(JSON.stringify(saved)).not.toContain('private provider details');
    if (mode === 'rewind') {
      expect(concurrent.status).toBe(409);
      const { body } = await f.call(f.resource, 'GET');
      expect(body.delivery).toMatchObject({
        githubPhase: 'publishing',
        repositories: [{ repoId: repo, status: 'uncertain' }],
      });
      expect(saved.repositories[0].deliveryMarker).toBeTruthy();
      expect(JSON.stringify(body)).not.toContain(saved.repositories[0].deliveryMarker);
      expect(body.delivery.repositories[0]).not.toHaveProperty('headSha');
      expect(body.delivery).not.toHaveProperty('scope');
      expect((await again()).status).toBe(202);
      expect((await records()).deliveries).toEqual([saved]);
    } else {
      expect(saved.repositories[0]).not.toHaveProperty('deliveryMarker');
      // Rejoining must not restore the original run's publication grant.
      await membership('member');
    }
    await pool.query(
      "UPDATE process_records SET data=data || $2::jsonb WHERE execution_id=$1 AND record_key LIKE 'DELIVERY#%'",
      [f.scope.intentId, { availableAt: '2000-01-01' }],
    );
    expect(await tick()).toBe(mode === 'rewind' ? 'idle' : 'retry');
    expect(publish).toHaveBeenCalledOnce();
  },
);

it('keeps revocation scoped to one of two GitHub deliveries on the same route', async (t) => {
  const revoked = await rewoundGitHubDelivery(t);
  const active = await rewoundGitHubDelivery(t);
  await revoked.membership(null);

  const publish = vi.fn(async (_target, _row, beforeCreate) => {
    await beforeCreate();
    return { status: 'succeeded', prState: 'open' };
  });
  const tick = () => controller.reconcileDelivery(active.f.scope.route, { publish });
  expect([await tick(), await tick()].toSorted()).toEqual(['done', 'retry']);
  expect(publish).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ projectId: active.f.scope.projectId }),
    expect.objectContaining({ branch: intentGitBranch(active.f.scope), repoId: active.repo }),
    expect.any(Function),
  );
  const [blocked] = (await revoked.records()).deliveries;
  expect(blocked.repositories[0]).not.toHaveProperty('deliveryMarker');
  const [delivered] = (await active.records()).deliveries;
  expect(delivered.repositories[0].deliveryMarker).toBeTruthy();
});

it('reuses the sealed upstream workspace and redeems only the new worker attempt after rewind', async () => {
  const f = await hostedRun(true);
  const work = managedWork(f);
  const { intentId: executionId } = f.scope;
  await f.step();
  await f.step();
  const upstream = await work('SUCCEEDED', undefined);
  await f.step();
  await f.step();
  const discarded = await work('FAILED', upstream);
  expect(await f.step()).toEqual({ state: 'FAILED' });
  const fromStageId = f.dispatch.mock.calls.at(-1)[0].stage.stageId;
  // A missing upstream receipt must not fall back to the failed stage's workspace.
  const jobKey = 'INTENT_JOB#' + upstream.dispatchId;
  await pool.query(
    "UPDATE process_records SET data=data-'checkpoint' WHERE execution_id=$1 AND record_key=$2",
    [executionId, jobKey],
  );
  expect((await f.post('rewind', { fromStageId })).status).toBe(409);
  expect((await platform.execution.getExecution(executionId)).status).toBe('FAILED');
  await pool.query(
    "UPDATE process_records SET data=jsonb_set(data,'{checkpoint}',$3::jsonb) WHERE execution_id=$1 AND record_key=$2",
    [executionId, jobKey, upstream],
  );
  const restarted = await f.post('rewind', { fromStageId });
  expect(restarted).toMatchObject({ status: 202, body: { steering: null } });
  const scope = {
    ...f.scope,
    orchestratorRunId: (await platform.execution.getExecution(executionId)).orchestratorRunId,
  };
  const step = () =>
    controller.step(scope, { activities: platform.controllerActivities, dispatch: f.dispatch });
  await step();
  await step();
  const saved = await work('SUCCEEDED', upstream);
  expect(saved.dispatchId).not.toEqual(discarded.dispatchId);
  expect(await step()).toEqual({ state: 'WAITING' });
  const parked = await platform.execution.getExecution(executionId);
  const gate = await platform.execution.getHumanTask(executionId, parked.pendingHumanTaskId);
  expect(gate).toMatchObject({ stageAttempt: 1, status: 'pending' });
  expect(
    (
      await f.call(f.resource + '/gates/' + gate.humanTaskId + '/answer', 'POST', {
        answer: { decision: 'approve' },
      })
    ).status,
  ).toBe(200);
  expect(await step()).toEqual({ state: 'SUCCEEDED' });

  // A second rewind from the first stage drops both prior workspaces.
  // Its downstream attempt must earn a new approval, even after success.
  const second = await f.post('rewind', {
    ifRunVersion: restarted.body.intent.hostedCopilot.runVersion,
    fromStageId: f.dispatch.mock.calls[0][0].stage.stageId,
  });
  expect(second.status).toBe(202);
  const replacement = await platform.execution.getExecution(executionId);
  const nextStep = () =>
    controller.step(
      { ...scope, orchestratorRunId: replacement.orchestratorRunId },
      { activities: platform.controllerActivities, dispatch: f.dispatch },
    );
  await nextStep();
  await nextStep();
  const rebuilt = await work('SUCCEEDED', undefined);
  await nextStep();
  await nextStep();
  await work('SUCCEEDED', rebuilt);
  expect(await nextStep()).toEqual({ state: 'WAITING' });
  const latest = await platform.execution.getExecution(executionId);
  expect(latest.pendingHumanTaskId).not.toBe(gate.humanTaskId);
  expect(
    await platform.execution.getHumanTask(executionId, latest.pendingHumanTaskId),
  ).toMatchObject({ stageAttempt: 2, status: 'pending' });
  expect((await platform.execution.getHumanTask(executionId, gate.humanTaskId)).status).toBe(
    'answered',
  );
});

it('rolls back archival, stage retirement and a queued replacement together', async () => {
  const f = await hostedRun();
  const { intentId } = f.scope;
  await f.step();
  await f.step();
  const { stageInstanceId } = f.worker();
  const stage = f.dispatch.mock.calls[0][0].stage;
  await platform.knowledge.createArtifact(f.scope, artifact('original', stageInstanceId));
  await f.complete();
  const meta = await platform.execution.getExecution(intentId);
  const input = { fromStageId: stage.stageId };
  await pool.query(
    "ALTER TABLE process_records ADD CONSTRAINT fail_rewind_test CHECK(record_key NOT LIKE 'INTENT_ARCHIVE#%') NOT VALID",
  );
  try {
    await expect(
      controller.lifecycle.rewind({
        projectId: f.scope.projectId,
        intentId,
        userId: f.userId,
        input: { ...input, ifRunVersion: f.runVersion },
      }),
    ).rejects.toMatchObject({ code: '23514' });
    expect(await platform.execution.getExecution(intentId)).toEqual(meta);
    expect((await platform.execution.getHumanTask(intentId, meta.pendingHumanTaskId)).status).toBe(
      'pending',
    );
    expect(
      await platform.knowledge.readArtifactHeads(f.scope, { withContent: false }),
    ).toHaveLength(1);
    expect((await f.signals()).filter((s) => s.signal_name === 'intent-start')).toHaveLength(1);
  } finally {
    await pool.query('ALTER TABLE process_records DROP CONSTRAINT fail_rewind_test');
  }
  expect((await f.post('rewind', input)).status).toBe(202);
});

async function hostedLanes(options) {
  const f = await hostedRun(true, true, options);
  const { intentId } = f.scope;
  const records = () => platform.execution.getExecutionRecords(intentId);
  const drive = async () => {
    for (let n = 0; n < 40; n++) {
      const result = await controller.step(f.scope, {
        activities: platform.controllerActivities,
        dispatch: f.dispatch,
      });
      if (result.state !== 'RUNNING') return result.state;
    }
    throw new Error('Controller did not reach a stable wait');
  };
  const pending = async (unit) =>
    (await records()).humanTasks.find(
      (g) => g.status === 'pending' && (!unit || g.unitSlug === unit),
    );
  const answer = async (decision, unit) => {
    const task = await pending(unit);
    const path = f.resource + '/gates/' + task.humanTaskId + '/answer';
    const input = { answer: { decision } };
    expect((await api(other)(path, 'POST', input)).status).toBe(403);
    const result = await f.call(path, 'POST', input);
    expect(result.status).toBe(200);
    return drive();
  };
  const complete = async (call = f.dispatch.mock.calls.at(-1)[0]) => {
    const { ownership } = call;
    const { stageInstanceId, stageCallbackId } = ownership;
    await platform.execution.updateStageState({
      executionId: intentId,
      stageInstanceId,
      ownership,
      state: 'SUCCEEDED',
    });
    await controller.completeStage(f.scope, {
      stageInstanceId,
      stageCallbackId,
      state: 'SUCCEEDED',
    });
  };
  await drive();
  const producer = f.worker().stageInstanceId;
  const dag = [
    '```yaml',
    'units:',
    ...['a', 'b', 'c'].map((n) => '  - name: ' + n + '\n    depends_on: []'),
    '```',
  ].join('\n');
  await platform.knowledge.createArtifact(f.scope, {
    ...artifact('dag', producer, dag),
    artifactType: 'unit-of-work-dependency',
  });
  await complete();
  await drive();
  await answer('approve');
  const first = f.dispatch.mock.calls.at(-1)[0].stage;
  await complete();
  await drive();
  if (options?.reviewBuild) await answer('approve', 'a');
  const last = f.dispatch.mock.calls.at(-1)[0].stage;
  await complete();
  await drive();
  return { ...f, first, last, drive, complete, answer, pending, records };
}

it('authorizes the hosted section and lane gates against their own pinned identities', async () => {
  const f = await hostedLanes();
  const access = createCollaborationAccess(platform, { secret: randomUUID() });
  const room = (gate) =>
    access.lookup({
      docName: 'intent-review-' + f.scope.intentId + '-' + gate.humanTaskId,
      scope: 'intent:' + f.scope.intentId,
      sub: f.userId,
    });
  const lane = await f.pending('a');
  expect(lane.laneGate).toBe(true);
  expect((await room(lane)).write).toBe(true);
  await f.answer('approve', 'a');
  expect((await room(lane)).read).toBe(false);
  const solo = await f.pending();
  expect(solo.detail.walkingSkeleton).toBe(true);
  expect((await room(solo)).write).toBe(true);
  await f.answer('approve');
  expect((await room(solo)).read).toBe(false);
  const ladder = await f.pending();
  expect((await room(ladder)).read).toBe(false);
  expect((await editorFor(f, ladder.humanTaskId).save({ feedback: 'not a review' })).status).toBe(
    409,
  );
  await f.answer('gated');
  const branches = f.dispatch.mock.calls.slice(-2).map(([c]) => c);
  expect(branches.map((c) => c.stage.unitSlug)).toEqual(['b', 'c']);
  await Promise.all(branches.map((c) => f.complete(c)));
  await f.drive();
  await Promise.all(f.dispatch.mock.calls.slice(-2).map(([c]) => f.complete(c)));
  await f.drive();
  const b = editorFor(f, (await f.pending('b')).humanTaskId);
  const c = editorFor(f, (await f.pending('c')).humanTaskId);
  const saves = await Promise.all([b.save({ feedback: 'left' }), c.save({ feedback: 'right' })]);
  expect(saves.map((r) => r.status)).toEqual([200, 200]);
  expect((await c.read()).draftFeedback).toBe('right');
  await f.answer('approve', 'c');
  expect(await c.read()).not.toHaveProperty('draftFeedback');
  expect((await f.pending('b')).draftFeedback).toBe('left');
  await f.answer('approve', 'b');
  const batch = await f.pending();
  expect(batch.detail.unitSlugs).toEqual(['b', 'c']);
  expect((await room(batch)).write).toBe(true);
  const review = editorFor(f, batch.humanTaskId);
  expect((await review.save({ feedback: 'Do not include on approval' })).status).toBe(200);
  expect(await f.answer('approve')).toBe('SUCCEEDED');
  expect(await review.read()).not.toHaveProperty('draftFeedback');
  expect((await review.read()).answer).toEqual({ decision: 'approve' });
  expect((await room(batch)).read).toBe(false);
});

it.each(['skeleton', 'batch'])(
  'passes all accepted %s feedback to every revised lane',
  async (kind) => {
    const f = await hostedLanes();
    await f.answer('approve', 'a');
    if (kind === 'batch') {
      await f.answer('approve');
      await f.answer('gated');
      for (let i = 0; i < 2; i++) {
        await Promise.all(f.dispatch.mock.calls.slice(-2).map(([call]) => f.complete(call)));
        await f.drive();
      }
      await f.answer('approve', 'b');
      await f.answer('approve', 'c');
    }
    const review = editorFor(f, (await f.pending()).humanTaskId);
    // The former slice split the surrogate pair at UTF-16 position 16,384.
    const answer = { decision: 'request-changes', feedback: 'x'.repeat(16383) + '🚀追加の指示' };
    answer.feedback += 'a'.repeat(GATE_ANSWER_MAX_BYTES - gateAnswerBytes(answer));
    const submit = (feedback) =>
      f.call(review.path + '/answer', 'POST', {
        status: 'rejected',
        answer: { ...answer, feedback },
      });
    expect((await submit(answer.feedback + '!')).status).toBe(400);
    expect((await submit(answer.feedback)).status).toBe(200);
    const before = f.dispatch.mock.calls.length;
    await f.drive();
    const retries = f.dispatch.mock.calls.slice(before).map(([call]) => call);
    expect(retries.map((call) => call.stage.unitSlug)).toEqual(
      kind === 'batch' ? ['b', 'c'] : ['a'],
    );
    for (const call of retries) expect(call.retry.guidance).toBe(answer.feedback);
  },
);

it('redelivers only submitted skeleton feedback and starts a fresh review after revision', async () => {
  const f = await hostedLanes();
  await f.answer('approve', 'a');
  const review = editorFor(f, (await f.pending()).humanTaskId);
  expect((await review.save({ feedback: 'Unsubmitted' })).status).toBe(200);
  const feedback = 'Handle the empty response';
  const input = { status: 'rejected', answer: { decision: 'request-changes', feedback } };
  expect((await f.call(review.path + '/answer', 'POST', input)).status).toBe(200);
  expect((await f.call(review.path + '/answer', 'POST', input)).status).toBe(409);
  await f.drive();
  expect(f.dispatch.mock.calls.at(-1)[0]).toMatchObject({
    stage: { unitSlug: 'a', stageId: f.first.stageId },
    retry: { guidance: feedback },
  });
  await f.complete();
  await f.drive();
  await f.complete();
  await f.drive();
  await f.answer('approve', 'a');
  const next = await f.pending();
  expect(next.detail).toMatchObject({ walkingSkeleton: true, revision: 1 });
  expect(next.humanTaskId).not.toBe(review.humanTaskId);
  expect(next).not.toHaveProperty('draftFeedback');
  expect((await review.save({ feedback: 'Late edit' })).status).toBe(409);
  expect((await review.read()).answer).toEqual(input.answer);
});

it('normalizes a partial section rewind, preserves the producer and invalidates the solo gate', async () => {
  const f = await hostedLanes();
  await f.answer('approve', 'a');
  const gate = await f.pending();
  const review = editorFor(f, gate.humanTaskId);
  expect((await review.save({ feedback: 'Withdrawn on rewind' })).status).toBe(200);
  const { intentId } = f.scope;
  const prior = await f.records();
  const request = { fromStageId: f.last.stageId, guidance: 'Check all units' };
  const results = await Promise.all([f.post('rewind', request), f.post('rewind', request)]);
  expect(results.map((r) => r.status).toSorted()).toEqual([202, 409]);
  const { intent, steering } = results.find((r) => r.status === 202).body;
  expect(intent.rewindFromStageId).toBe(f.first.stageId);
  expect(steering.targetStageId).toBe(f.first.stageId);
  const current = await f.records();
  expect(current.humanTasks.find((t) => t.humanTaskId === gate.humanTaskId).status).toBe(
    'superseded',
  );
  expect(await review.read()).not.toHaveProperty('draftFeedback');
  expect((await review.save({ feedback: 'Retired' })).status).toBe(409);
  expect(current.stages.filter((s) => s.unitSlug).map((s) => s.attempt)).toEqual([1, 1]);
  expect(current.stages.find((s) => !s.unitSlug)).toEqual(prior.stages.find((s) => !s.unitSlug));
  expect(current.unitPlan.autonomyMode).toBeNull();
  expect(await f.drive()).toBe('SUPERSEDED');
  f.scope.orchestratorRunId = (await platform.execution.getExecution(intentId)).orchestratorRunId;
  expect(await f.drive()).toBe('WAITING');
  expect(f.dispatch.mock.calls.at(-1)[0].stage).toMatchObject({
    stageId: f.first.stageId,
    unitSlug: 'a',
  });
  expect((await f.records()).units.map((l) => l.state).toSorted()).toEqual([
    'PENDING',
    'PENDING',
    'RUNNING',
  ]);
});

it('cannot retain a successful sibling stage still waiting for required approval', async () => {
  const f = await hostedLanes({ reviewBuild: true });
  await f.answer('approve', 'a');
  await f.answer('approve');
  await f.answer('autonomous');
  await Promise.all(f.dispatch.mock.calls.slice(-2).map(([c]) => f.complete(c)));
  await f.drive();
  await f.answer('approve', 'b');
  await f.complete();
  await f.drive();
  expect((await f.pending('b')).stageInstanceId).toBe(f.worker().stageInstanceId);
  expect((await f.pending('c')).stageInstanceId).not.toBe(f.worker().stageInstanceId);
  const result = await f.post('rewind', { fromStageId: f.last.stageId });
  expect(result.status).toBe(202);
  expect(result.body.intent.rewindFromStageId).toBe(f.first.stageId);
});

it('rewinds all reached units at the selected stage and archives only their downstream outputs', async () => {
  const f = await hostedLanes();
  await f.answer('approve', 'a');
  await f.answer('approve');
  await f.answer('gated');
  const branches = f.dispatch.mock.calls.slice(-2).map(([c]) => c);
  await Promise.all(branches.map((c) => f.complete(c)));
  await f.drive();
  const last = f.dispatch.mock.calls.slice(-2).map(([c]) => c);
  for (const { stage } of [...branches, ...last]) {
    const doc = artifact(stage.stageInstanceId, stage.stageInstanceId);
    await platform.knowledge.createArtifact(f.scope, {
      ...doc,
      provenance: { ...doc.provenance, unitSlug: stage.unitSlug, sectionIndex: 1 },
    });
  }
  await Promise.all(last.map((c) => f.complete(c)));
  await f.drive();
  await f.answer('approve', 'b');
  await f.answer('approve', 'c');
  const before = await f.records();
  const restart = await f.post('rewind', { fromStageId: f.last.stageId });
  expect(restart).toMatchObject({
    status: 202,
    body: { intent: { rewindFromStageId: f.last.stageId } },
  });
  const after = await f.records();
  const initial = (records) => records.stages.filter((s) => s.stageId === f.first.stageId);
  expect(initial(after)).toEqual(initial(before));
  expect(after.stages.filter((s) => s.stageId === f.last.stageId).map((s) => s.attempt)).toEqual([
    1, 1, 1,
  ]);
  const heads = await platform.knowledge.readArtifactHeads(f.scope, { withContent: false });
  expect(heads.map((h) => h.id).toSorted()).toEqual(
    ['dag', ...branches.map((c) => c.stage.stageInstanceId)].toSorted(),
  );
  await expect(f.complete(last[0])).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
  f.scope.orchestratorRunId = after.meta.orchestratorRunId;
  await f.drive();
  expect(f.dispatch.mock.calls.at(-1)[0].stage).toMatchObject({
    unitSlug: 'a',
    stageId: f.last.stageId,
  });
  await f.complete();
  await f.drive();
  expect((await f.pending('a')).stageAttempt).toBe(1);
  await f.answer('approve', 'a');
  await f.answer('approve');
  await f.answer('autonomous');
  expect(f.dispatch.mock.calls.slice(-2).map(([c]) => [c.stage.stageId, c.stage.unitSlug])).toEqual(
    [
      [f.last.stageId, 'b'],
      [f.last.stageId, 'c'],
    ],
  );
});

it('rebases a retained lane checkpoint onto its clean fork and binds Copilot to the replacement attempt', async () => {
  const f = await hostedRun(true, true);
  const work = managedWork(f);
  const { intentId } = f.scope;
  const step = () =>
    controller.step(f.scope, { activities: platform.controllerActivities, dispatch: f.dispatch });
  const drive = async () => {
    for (let i = 0; i < 25; i++) {
      const r = await step();
      if (r.state !== 'RUNNING') return r.state;
    }
    throw new Error('Did not settle');
  };
  const approve = async () => {
    const gate = (await platform.execution.getExecutionRecords(intentId)).humanTasks.find(
      (g) => g.status === 'pending',
    );
    expect(
      (
        await f.call(f.resource + '/gates/' + gate.humanTaskId + '/answer', 'POST', {
          answer: { decision: 'approve' },
        })
      ).status,
    ).toBe(200);
    return drive();
  };
  const joins = [];
  f.dispatch.integrate = async (input) => {
    const checkpoint = {
      dispatchId: input.dispatchId,
      ref: randomUUID(),
      stageInstanceId: input.lane.stageInstanceId,
      cli: null,
      cliSessionId: null,
    };
    joins.push({ input, checkpoint });
    return { ok: true, checkpoint, integrationResults: [] };
  };
  await drive();
  const producer = await work('SUCCEEDED', undefined);
  await platform.knowledge.createArtifact(f.scope, {
    ...artifact(
      'dag',
      producer.stageInstanceId,
      '```yaml\nunits:\n  - name: a\n    depends_on: []\n```',
    ),
    artifactType: 'unit-of-work-dependency',
  });
  await drive();
  await approve();
  const kept = await work('SUCCEEDED', producer);
  await drive();
  const target = f.dispatch.mock.calls.at(-1)[0].stage.stageId;
  const discarded = await work('SUCCEEDED', kept);
  await drive();
  await approve();
  expect(joins[0].input.lane).toEqual(discarded);
  expect(await approve()).toBe('SUCCEEDED');
  const response = await f.post('rewind', { fromStageId: target });
  expect(response.status).toBe(202);
  f.scope.orchestratorRunId = (await platform.execution.getExecution(intentId)).orchestratorRunId;
  await drive();
  expect(joins[1].input).toMatchObject({
    restore: true,
    lane: kept,
    base: producer,
    head: producer,
  });
  const replacement = await work('SUCCEEDED', joins[1].checkpoint);
  expect(replacement.stageInstanceId).toBe(discarded.stageInstanceId);
  expect(replacement.dispatchId).not.toBe(discarded.dispatchId);
  await drive();
  await approve();
  expect(await approve()).toBe('SUCCEEDED');
});

it('retires an old DAG before re-promotion and never recycles a returning lane attempt', async () => {
  const f = await hostedLanes();
  await f.answer('approve', 'a');
  const producer = f.dispatch.mock.calls[0][0].stage;
  const replaced = await f.post('rewind', { fromStageId: producer.stageId });
  expect(replaced.status).toBe(202);
  const after = await f.records();
  expect(after.unitPlan).toBeNull();
  expect(after.units).toEqual([]);
  expect(after.stages.map((s) => s.stageId)).toEqual([producer.stageId]);
  f.scope.orchestratorRunId = after.meta.orchestratorRunId;
  await f.drive();
  const doc = artifact(
    'dag',
    producer.stageInstanceId,
    '```yaml\nunits:\n  - name: a\n    depends_on: []\n  - name: new\n    depends_on: [a]\n```',
  );
  await platform.knowledge.createArtifact(f.scope, {
    ...doc,
    provenance: { ...doc.provenance, stageAttempt: 1 },
    artifactType: 'unit-of-work-dependency',
  });
  await f.complete();
  await f.drive();
  await f.answer('approve');
  const fresh = await f.records();
  expect(fresh.units.map((u) => u.slug).toSorted()).toEqual(['a', 'new']);
  expect(fresh.stages.find((s) => s.unitSlug === 'a').attempt).toBe(1);
});

it.for(['answer', 'rewind'])('keeps concurrent lane drafts separate on %s', async (action) => {
  const f = await hostedLanes();
  const { intentId: executionId } = f.scope;
  const path = (id) => f.resource + '/gates/' + id;
  const save = (id, value) => f.call(path(id) + '/draft', 'PUT', questionDraft(value));
  const validation = await f.pending('a');
  expect((await save(validation.humanTaskId, 'invalid')).status).toBe(409);
  await f.answer('approve', 'a');
  await f.answer('approve');
  await f.answer('gated');
  const [b, c] = await Promise.all(
    f.dispatch.mock.calls.slice(-2).map(async ([{ stage, ownership }]) => {
      const { stageInstanceId, unitSlug, sectionIndex } = stage;
      const { humanTaskId } = await platform.execution.createHumanTask({
        executionId,
        stageInstanceId,
        unitSlug,
        sectionIndex,
        ownership,
        kind: 'question',
        questions: structuredQuestions,
      });
      await controller.completeStage(f.scope, {
        stageInstanceId,
        stageCallbackId: ownership.stageCallbackId,
        state: 'WAITING_FOR_HUMAN',
      });
      return humanTaskId;
    }),
  );
  await f.drive();
  const responses = await Promise.all([save(b, 'left'), save(c, 'right')]);
  expect(responses.map((r) => r.status)).toEqual([200, 200]);
  expect((await f.pending('b')).draftAnswer).toEqual(questionDraft('left'));
  expect((await f.pending('c')).draftAnswer).toEqual(questionDraft('right'));
  if (action === 'answer') {
    const reply = await f.call(path(b) + '/answer', 'POST', {
      answer: { answers: questionDraft('submitted').answers },
    });
    expect(reply.status, reply.body.error).toBe(200);
    await f.drive();
    expect(f.dispatch.mock.calls.at(-1)[0].resumeHumanTaskId).toBe(b);
    expect((await f.pending('c')).draftAnswer).toEqual(questionDraft('right'));
    expect((await save(c, 'still available')).status).toBe(200);
  } else {
    const response = await f.post('rewind', { fromStageId: f.first.stageId });
    expect(response.status, response.body.error).toBe(202);
    expect((await f.records()).humanTasks.some((t) => t.draftAnswer)).toBe(false);
    expect((await save(c, 'stale')).status).toBe(409);
  }
  expect((await save(b, 'stale')).status).toBe(409);
});

it('offers rewind only at a fully parked lane boundary and withdraws it on the first answer', async () => {
  const f = await hostedLanes();
  const detail = async () => (await f.call(f.resource, 'GET')).body.intent;
  expect((await detail()).hostedCopilot.lanesParked).toBe(true);
  await f.answer('approve', 'a');
  await f.answer('approve');
  await f.answer('gated');
  const request = { fromStageId: f.first.stageId };
  expect((await f.post('rewind', request)).status).toBe(409);
  await Promise.all(f.dispatch.mock.calls.slice(-2).map(([c]) => f.complete(c)));
  await f.drive();
  const [b, c] = f.dispatch.mock.calls.slice(-2).map(([call]) => call);
  await f.complete(b);
  await f.drive();
  expect((await detail()).hostedCopilot.lanesParked).toBeUndefined();
  expect((await f.post('cancel')).status).toBe(409);
  await f.complete(c);
  await f.drive();
  expect((await detail()).hostedCopilot.lanesParked).toBe(true);
  const task = await f.pending('b');
  await f.call(f.resource + '/gates/' + task.humanTaskId + '/answer', 'POST', {
    answer: { decision: 'approve' },
  });
  expect((await f.post('rewind', request)).status).toBe(409);
  expect((await detail()).hostedCopilot.lanesParked).toBeUndefined();
  await f.drive();
  expect((await f.post('rewind', request)).status).toBe(202);
  expect((await f.records()).humanTasks.some((t) => t.status === 'pending')).toBe(false);
});

it('offers only approved GitHub issues to members and pins the verified source across draft configuration', async () => {
  const repo = 'team/tracked';
  const {
    scope: { projectId },
  } = await fork(false, false, { gitRepo: repo });
  const binding = {
    projectId,
    repo,
    repositoryId: 81,
    installationId: 17,
    issueReaderInstallationId: 18,
    baseBranch: 'main',
  };
  approvedRepos.push(binding);
  const issue = {
    number: 9,
    title: 'Issue',
    node_id: 'private-node',
    html_url: 'https://github.com/' + repo + '/issues/9',
    state: 'open',
  };
  issueFetch.mockImplementation(async (url) => {
    const path = new URL(url).pathname;
    if (path.endsWith('/comments')) return Response.json([{ id: 1, body: 'Repro' }]);
    if (path.endsWith('/issues/9')) return Response.json(issue);
    if (path.endsWith('/issues')) return Response.json([issue]);
    throw new Error('Unexpected issue request');
  });
  const userId = await user();
  await platform.membership.change({
    spaceId: projectId,
    userId,
    actorId: owner,
    role: 'member',
    action: 'member-added',
  });
  const call = api(userId);
  const rootPath = '/projects/' + projectId;
  const source = {
    bindingId: 'github-issues-81',
    resourceId: '9',
    resourceType: 'issue',
    resourceUrl: issue.html_url,
  };
  const list = rootPath + '/trackers/' + source.bindingId + '/issues';
  const path = rootPath + '/intents';
  const input = { draftOnly: true, title: 'Seed', prompt: 'Imported text', source };
  expect((await api(other)(list)).status).toBe(403);
  expect((await api(other)(path, 'POST', input)).status).toBe(403);
  expect((await call(list.replace(source.bindingId, 'github-issues-82'))).status).toBe(409);
  expect(issueFetch).not.toHaveBeenCalled();
  const project = (await call(rootPath)).body;
  expect(project.trackers).toMatchObject([{ id: source.bindingId, externalProjectKey: repo }]);
  expect(JSON.stringify(project)).not.toContain('nstallationId');
  expect((await call(list)).body.items).toMatchObject([{ resourceId: '9' }]);
  expect((await call(list + '/9/comments?page=1')).body.comments).toMatchObject([
    { body: 'Repro' },
  ]);
  const draft = await call(path, 'POST', input);
  expect(draft).toMatchObject({
    status: 201,
    body: { source: { ...source, provider: 'github-issues' } },
  });
  const lookup =
    path +
    '?' +
    new URLSearchParams({
      sourceBindingId: source.bindingId,
      sourceResourceType: source.resourceType,
      sourceResourceId: source.resourceId,
    });
  expect((await api(other)(lookup)).status).toBe(403);
  expect((await call(path + '?sourceBindingId=' + source.bindingId)).status).toBe(400);
  const matches = await call(lookup);
  expect(matches).toMatchObject({
    status: 200,
    body: { complete: true, items: [{ id: draft.body.id, title: 'Seed', status: 'DRAFT' }] },
  });
  expect(matches.body.items[0]).not.toHaveProperty('prompt');
  expect(matches.body.items[0]).not.toHaveProperty('source');
  expect(
    (await call(lookup.replace('sourceResourceId=9', 'sourceResourceId=10'))).body.items,
  ).toEqual([]);
  const item = path + '/' + draft.body.id;
  const patch = (ifDraftRevision, fields) => call(item, 'PATCH', { ifDraftRevision, ...fields });
  expect((await patch(0, { source: { ...source, nodeId: 'fake' } })).status).toBe(400);
  expect((await patch(0, { source: null })).body.source).toBeNull();
  expect((await call(lookup)).body.items).toEqual([]);
  const requests = issueFetch.mock.calls.length;
  expect(await patch(0, { source })).toMatchObject({
    status: 409,
    body: { code: 'edit_conflict' },
  });
  expect(issueFetch).toHaveBeenCalledTimes(requests);
  expect((await patch(1, { source })).body.source).toMatchObject(source);
  expect(
    (await patch(2, { configuration: { kind: 'aidlc', initial: true } })).body.source,
  ).toMatchObject(source);
  expect((await patch(3, { prompt: 'Edited' })).body.source).toMatchObject(source);
  expect((await patch(4, { source })).body.source).toMatchObject(source);
  await connect(userId);
  const start = () => call(item + '/start', 'POST', { ifDraftRevision: 5, agentCli: 'copilot' });
  binding.installationId = 99;
  expect((await start()).status).not.toBe(200);
  binding.installationId = 17;
  expect((await start()).status).toBe(200);
  const detail = (await call(item)).body;
  expect(detail.intent.source).toMatchObject(source);
  expect(JSON.stringify(detail)).not.toContain('private-node');
  const { rows } = await pool.query(
    "SELECT data FROM process_records WHERE execution_id=$1 AND record_key LIKE 'INTENT#%'",
    [draft.body.id],
  );
  expect(rows[0].data.plan.githubIssue).toMatchObject({
    binding,
    nodeId: issue.node_id,
    number: 9,
  });
});

it('imports only the pinned source, retires removed files and seals the selected versions at start', async ({
  onTestFinished,
}) => {
  const repo = 'team/files';
  const {
    scope: { projectId },
  } = await fork(false, false, { gitRepo: repo });
  approvedRepos.push({
    projectId,
    repo,
    repositoryId: 101,
    installationId: 90,
    issueReaderInstallationId: 91,
    baseBranch: 'main',
  });
  const connectionString = process.env.PLATFORM_TEST_BLOB_CONNECTION;
  const containerName = 'imports-' + randomUUID();
  const container =
    BlobServiceClient.fromConnectionString(connectionString).getContainerClient(containerName);
  await container.create();
  onTestFinished(() => container.delete());
  const blobs = createAzuriteBlobStore({ connectionString, containerName });
  const put = vi.fn(blobs.put);
  const retireReservation = vi.fn(blobs.retireReservation);
  let now = Date.now();
  const host = await createPostgresPlatform({
    intentLaunch: { ...intentLaunch, github: approvedRepos, issues },
    pool,
    blobs: { ...blobs, put, retireReservation },
    clock: () => new Date(now).toISOString(),
    provider: 'local',
    binding: platform.binding,
  });
  const issue = {
    number: 10,
    node_id: 'private-node',
    state: 'open',
    html_url: 'https://github.com/' + repo + '/issues/10',
  };
  const source = {
    bindingId: 'github-issues-101',
    resourceId: '10',
    resourceType: 'issue',
    resourceUrl: issue.html_url,
  };
  const url = 'https://github.com/user-attachments/files/1/readme.txt';
  const download = vi.fn(async () => new Response('expected'));
  issueFetch.mockImplementation(async (target) => {
    if (target === url) return download();
    if (target.includes('/comments?'))
      return Response.json([{ id: 3, body: url + '?private=secret' }]);
    if (target.endsWith('/issues/10')) return Response.json(issue);
    throw new Error('Unexpected URL');
  });
  const userId = await user();
  await platform.membership.change({
    spaceId: projectId,
    userId,
    actorId: owner,
    role: 'member',
    action: 'member-added',
  });
  const call = api(userId, true, host);
  const path = '/projects/' + projectId + '/intents';
  const draft = await call(path, 'POST', {
    draftOnly: true,
    title: 'Files',
    prompt: 'Use context',
    source,
  });
  const item = path + '/' + draft.body.id;
  const files = item + '/attachments',
    discovery = files + '/import';
  issueFetch.mockClear();
  expect((await api(other, true, host)(discovery)).status).toBe(403);
  expect((await call(discovery, 'POST', { attachmentId: 'fake', url })).status).toBe(400);
  expect(issueFetch).not.toHaveBeenCalled();
  const found = await call(discovery);
  expect(found.body.attachments).toMatchObject([{ filename: 'readme.txt', commentId: '3' }]);
  expect(JSON.stringify(found.body)).not.toContain('private');
  const input = { attachmentId: found.body.attachments[0].id };
  const submit = () => call(discovery, 'POST', input);
  download.mockImplementationOnce(async () => {
    expect((await call(item, 'PATCH', { source: null, ifDraftRevision: 0 })).status).toBe(200);
    return new Response('stale');
  });
  expect((await submit()).status).toBe(409);
  expect((await call(files)).body.attachments).toEqual([]);
  expect((await call(item, 'PATCH', { source, ifDraftRevision: 1 })).status).toBe(200);
  // Simulate losing the entire API invocation after Blob accepted the write.
  let lost;
  put.mockImplementationOnce(async (...args) => {
    lost = await blobs.put(...args);
    throw new Error('lost acknowledgement');
  });
  await expect(
    host.controllerActivities.intentWorkflow.files.importFiles(
      { projectId, intentId: draft.body.id, userId },
      input.attachmentId,
    ),
  ).rejects.toThrow('lost acknowledgement');
  expect((await call(files)).body.attachments).toEqual([]);
  now += 301000;
  retireReservation.mockRejectedValueOnce(new Error('private provider error'));
  await expect(host.controllerActivities.intentWorkflow.files.cleanup()).rejects.toMatchObject({
    code: 'FILE_CLEANUP_PENDING',
  });
  await host.controllerActivities.intentWorkflow.files.cleanup();
  await expect(blobs.get({ projectId, intentId: draft.body.id }, lost.ref)).rejects.toMatchObject({
    code: 'BLOB_REFERENCE_UNAVAILABLE',
  });
  const [a, b] = await Promise.all([submit(), submit()]);
  expect(a).toEqual(b);
  expect(a.body).toMatchObject({
    status: 'imported',
    attachment: {
      filename: 'readme.txt',
      size: 8,
      source: { ...source, commentId: '3', attachmentUrl: url },
    },
  });
  const first = a.body.attachment;
  expect((await submit()).body.attachment).toEqual(first);
  expect((await call(discovery)).body.attachments).toEqual([]);
  expect((await call(files)).body).toEqual({ attachments: [first], attachmentRevision: 1 });
  const info = await call(files + '?download=' + first.attachmentId);
  expect(info.body).toMatchObject({ transport: 'application', previewSupported: false });
  expect((await api(other, true, host)(info.body.url)).status).toBe(403);
  const content = await call(info.body.url);
  expect(content.body.toString()).toBe('expected');
  expect(content.headers['Content-Disposition']).toMatch(/^attachment/);
  const remove = (revision) =>
    call(files + '/' + first.attachmentId + '?attachmentRevision=' + revision, 'DELETE');
  expect((await remove(0)).status).toBe(409);
  expect((await remove(1)).body).toEqual({ attachmentRevision: 2, attachments: [] });
  expect((await call(info.body.url)).status).toBe(404);
  await host.controllerActivities.intentWorkflow.files.cleanup();
  const next = (await submit()).body.attachment;
  expect(next.attachmentId).not.toBe(first.attachmentId);
  const configure = await api(userId)(item, 'PATCH', {
    configuration: { kind: 'aidlc', initial: true },
    ifDraftRevision: 2,
  });
  expect(configure.body.attachments).toEqual([next]);
  await connect(userId);
  expect(
    (await api(userId)(item + '/start', 'POST', { ifDraftRevision: 3, agentCli: 'copilot' }))
      .status,
  ).toBe(200);
  expect((await submit()).status).toBe(409);
  expect(
    (await call(files + '/' + next.attachmentId + '?attachmentRevision=3', 'DELETE')).status,
  ).toBe(409);
  const detail = await call(item);
  const { rows } = await pool.query(
    "SELECT data FROM process_records WHERE execution_id=$1 AND record_key LIKE 'INTENT#%'",
    [draft.body.id],
  );
  const [pin] = rows[0].data.plan.issueFiles;
  expect(pin).toMatchObject({
    attachmentId: next.attachmentId,
    sha256: createHash('sha256').update('expected').digest('hex'),
  });
  expect(detail.body.intent.attachments).toEqual([next]);
  expect(JSON.stringify(detail.body)).not.toContain(pin.ref);
  expect((await blobs.get({ projectId, intentId: draft.body.id }, pin.ref)).toString()).toBe(
    'expected',
  );
});

async function fileHost(onTestFinished) {
  const connectionString = process.env.PLATFORM_TEST_BLOB_CONNECTION;
  const containerName = 'uploads-' + randomUUID();
  const container =
    BlobServiceClient.fromConnectionString(connectionString).getContainerClient(containerName);
  await container.create();
  onTestFinished(() => container.delete());
  const blobs = createAzuriteBlobStore({ connectionString, containerName });
  let now = Date.now();
  const put = vi.fn(blobs.put);
  // The suite publishes its workflow catalog to memory. Exercise the real
  // Blob adapter for everything outside that catalog.
  const get = (scope, ref, options) =>
    scope.projectId === 'platform-catalog' ? objects.get(ref) : blobs.get(scope, ref, options);
  const host = await createPostgresPlatform({
    intentLaunch,
    pool,
    blobs: { ...blobs, put, get },
    clock: () => new Date(now).toISOString(),
    provider: 'local',
    binding: platform.binding,
  });
  return {
    host,
    blobs,
    put,
    advance: (ms) => {
      now += ms;
    },
  };
}

const note = { filename: 'details.txt', mimeType: 'text/plain', size: 5 };
it('reserves authenticated draft uploads, rejects unsafe content and pins only complete files at launch', async ({
  onTestFinished,
}) => {
  const { host, blobs } = await fileHost(onTestFinished);
  const { request } = await prepared();
  const { intentId, projectId, userId } = request;
  await connect(userId);
  const call = api(userId, true, host);
  const resource = '/projects/' + projectId + '/intents/' + intentId;
  const files = resource + '/attachments';
  const reserve = (attachments) => call(files + '/upload', 'POST', { attachments });
  expect((await call('/projects/' + projectId)).body.intentAttachmentUploads).toBe(true);
  expect(
    (await api(other, true, host)(files + '/upload', 'POST', { attachments: [note] })).status,
  ).toBe(403);
  for (const invalid of [
    { filename: '../x.txt' },
    { size: 0 },
    { mimeType: 'text/html' },
    { attachmentId: randomUUID() },
  ])
    expect((await reserve([{ ...note, ...invalid }])).status).toBe(400);
  const { uploads } = (await reserve([note, { ...note, filename: 'extra.txt' }])).body;
  const [a, b] = uploads;
  expect(a).toMatchObject({ transport: 'application', contentType: 'text/plain', expiresIn: 300 });
  expect(a.url).toBe(files + '/' + a.attachmentId + '/content');
  expect(JSON.stringify(a)).not.toContain('ref');
  const send = (file, body = 'hello', as = call) => as(file.url, 'PUT', body, file.contentType);
  expect((await send(a, 'hello', api(owner, true, host))).status).toBe(404);
  expect((await send(a, 'oops')).status).toBe(400);
  expect((await send(a, 'hi\0!!')).status).toBe(400);
  expect((await call(a.url, 'PUT', 'hello', 'text/html')).status).toBe(415);
  expect((await call(a.url)).status).toBe(404);
  const start = () => call(resource + '/start', 'POST', request.input);
  expect((await start()).status).toBe(409);
  expect((await Promise.all([send(a), send(a), send(b)])).map((r) => r.status)).toEqual([
    204, 204, 204,
  ]);
  expect((await send(a, 'other')).status).toBe(409);
  const current = (await call(files)).body;
  expect(current.attachmentRevision).toBe(2);
  expect(current.attachments).toHaveLength(2);
  expect((await call(a.url)).body.toString()).toBe('hello');
  expect((await start()).status).toBe(200);
  expect((await reserve([note])).status).toBe(409);
  expect((await send(a)).status).toBe(409);
  const { rows } = await pool.query(
    "SELECT data FROM process_records WHERE execution_id=$1 AND record_key LIKE 'INTENT#%'",
    [intentId],
  );
  expect(rows[0].data.plan.issueFiles).toHaveLength(2);
  for (const pin of rows[0].data.plan.issueFiles)
    expect((await blobs.get(request, pin.ref)).toString()).toBe('hello');
});

it('releases capacity on cancellation and retires interrupted uploads after expiry', async ({
  onTestFinished,
}) => {
  const { host, blobs, put, advance } = await fileHost(onTestFinished);
  const { request } = await prepared();
  const { intentId, projectId, userId } = request;
  const call = api(userId, true, host);
  const files = '/projects/' + projectId + '/intents/' + intentId + '/attachments';
  const reserve = (attachments) => call(files + '/upload', 'POST', { attachments });
  const { uploads } = (await reserve([note])).body;
  const [file] = uploads;
  expect(
    (await reserve(Array.from({ length: 5 }, () => ({ ...note, size: 5 * 1024 * 1024 })))).status,
  ).toBe(409);
  expect(
    (await call(files + '/' + file.attachmentId + '?attachmentRevision=0', 'DELETE')).status,
  ).toBe(200);
  expect((await call(file.url, 'PUT', 'hello', file.contentType)).status).toBe(409);
  const [second] = (await reserve([note])).body.uploads;
  let stored;
  put.mockImplementationOnce(async (...args) => {
    stored = await blobs.put(...args);
    advance(301000);
    return stored;
  });
  expect((await call(second.url, 'PUT', 'hello', second.contentType)).status).toBe(409);
  await host.controllerActivities.intentWorkflow.files.cleanup();
  expect((await call(files)).body.attachments).toEqual([]);
  await expect(blobs.get(request, stored.ref)).rejects.toMatchObject({
    code: 'BLOB_REFERENCE_UNAVAILABLE',
  });
  expect(
    (await reserve(Array.from({ length: 5 }, () => ({ ...note, size: 5 * 1024 * 1024 })))).status,
  ).toBe(200);
});

async function questionFiles(onTestFinished) {
  const f = await hostedRun();
  const storage = await fileHost(onTestFinished);
  const call = api(f.userId, true, storage.host);
  await f.step();
  await f.step();
  const { humanTaskId } = await platform.execution.createHumanTask({
    ...f.worker(),
    kind: 'question',
    prompt: 'Which design?',
    questions: [{ prompt: 'Color?' }, { prompt: 'Layout?' }],
  });
  const base = f.resource + '/attachments';
  const path = base + '?humanTaskId=' + humanTaskId;
  const reserve = (questionIndex, as = call) =>
    as(base + '/upload', 'POST', { humanTaskId, questionIndex, attachments: [note] });
  const upload = async (index) => {
    const result = await reserve(index);
    expect(result.status, result.body?.error).toBe(200);
    const [file] = result.body.uploads;
    expect((await call(file.url, 'PUT', 'notes', file.contentType)).status).toBe(204);
    return file;
  };
  const answer = (attachmentIds) =>
    call(f.resource + '/gates/' + humanTaskId + '/answer', 'POST', {
      answer: 'blue',
      attachmentIds,
    });
  return { ...f, ...storage, call, humanTaskId, base, path, reserve, upload, answer };
}

async function documentRoom(onTestFinished, { projectId, intentId }, docName) {
  const { host, blobs } = await fileHost(onTestFinished);
  const secret = randomUUID();
  const identity = {
    validateAccessToken: async (userId) => ({
      userId,
      expiresAt: Math.floor(Date.now() / 1000) + 300,
    }),
  };
  // Match the independent document service. It has no intent launch configuration.
  const service = {
    ...(await createPostgresPlatform({
      pool,
      provider: 'local',
      binding: host.binding,
      blobs: host.blobs,
    })),
    identity,
  };
  const access = createCollaborationAccess(service, { secret });
  const store = new PostgresStore({ pool, blobs });
  const start = async () => {
    const server = createPlatformCollaborationServer({
      platform: service,
      store,
      secret,
      id: randomUUID(),
      allowLoopback: true,
      config: {
        ...readConfig({ YJS_BIND_HOST: '127.0.0.1', YJS_CLUSTER_ENABLED: 'true' }),
        port: 0,
        saveMs: 25,
        shutdownMs: 2000,
      },
      logger: { log() {}, warn() {}, error() {} },
    });
    await server.listen();
    onTestFinished(() => server.close());
    return server;
  };
  const join = async (server, userId) => {
    const signed = await access.issueToken(await identity.validateAccessToken(userId), {
      projectId,
      intentId,
    });
    const client = await connectClient(server, docName, { user: userId, token: signed.token });
    onTestFinished(() => client.close());
    return client;
  };
  return { host, access, store, start, join };
}

it('keeps two editors connected through configuration and closes draft writes at start', async ({
  onTestFinished,
}) => {
  const { scope } = await fork();
  const { projectId } = scope;
  const member = await user();
  await platform.membership.change({
    spaceId: projectId,
    userId: member,
    actorId: owner,
    role: 'member',
    action: 'member-added',
  });
  const call = api(owner);
  const path = '/projects/' + projectId + '/intents';
  const { body: draft } = await call(path, 'POST', { draftOnly: true, prompt: 'Plan' });
  const intentId = draft.id;
  const resource = path + '/' + intentId;
  const docName = 'intent-draft-' + intentId;
  const { access, start, join } = await documentRoom(
    onTestFinished,
    { projectId, intentId },
    docName,
  );
  const server = await start();
  const a = await join(server, owner);
  const b = await join(server, member);
  a.doc.getText('prompt').insert(0, 'Plan');
  await a.flush();
  await expect.poll(() => b.doc.getText('prompt').toString()).toBe('Plan');
  const configured = await call(resource, 'PATCH', {
    ifDraftRevision: 0,
    configuration: { kind: 'aidlc', initial: true },
  });
  expect(configured).toMatchObject({ status: 200, body: { draftRevision: 1 } });
  const target = { docName, scope: 'intent:' + intentId, sub: member };
  expect((await access.lookup(target)).write).toBe(true);
  b.doc.getText('prompt').insert(4, ' together');
  await b.flush();
  await expect.poll(() => a.doc.getText('prompt').toString()).toBe('Plan together');

  const edit = { ifDraftRevision: 1, prompt: b.doc.getText('prompt').toString() };
  expect((await api(member)(resource, 'PATCH', edit)).status).toBe(200);
  expect(await call(resource, 'PATCH', { ...edit, prompt: 'Older' })).toMatchObject({
    status: 409,
    body: { code: 'edit_conflict' },
  });
  await connect(member);
  await controller.start({
    ...scope,
    userId: member,
    intentId,
    input: { agentCli: 'copilot', ifDraftRevision: 2 },
  });
  expect((await access.lookup(target)).write).toBe(false);
  expect(await call(resource, 'PATCH', edit)).toMatchObject({
    status: 409,
    body: { code: 'CONDITION_FAILED' },
  });
});

it.for(['sq', 'review'])(
  'restores shared %s edits on a cold host and closes the room after submission',
  async (kind, { onTestFinished }) => {
    const review = kind === 'review';
    const f = await (review ? openReview() : openQuestion());
    const { projectId, intentId } = f.scope;
    const docName = 'intent-' + kind + '-' + intentId + '-' + f.humanTaskId;
    const { host, access, store, start, join } = await documentRoom(
      onTestFinished,
      f.scope,
      docName,
    );
    const target = { docName, sub: f.userId, scope: 'intent:' + intentId };
    const viewer = await user();
    await platform.membership.change({
      spaceId: projectId,
      userId: viewer,
      actorId: owner,
      role: 'viewer',
      action: 'member-added',
    });
    expect(await access.lookup(target)).toMatchObject({ read: true, write: true });
    expect(await access.lookup({ ...target, sub: viewer })).toMatchObject({
      read: true,
      write: false,
    });
    for (const change of [
      { sub: other },
      { scope: 'intent:' + randomUUID() },
      { docName: docName + '-bad' },
    ])
      expect(await access.lookup({ ...target, ...change })).toMatchObject({
        read: false,
        write: false,
      });
    expect(
      (await access.lookup({ ...target, docName: docName.replace(kind, review ? 'sq' : 'review') }))
        .write,
    ).toBe(false);
    const server = await start();
    const a = await join(server, owner);
    const b = await join(server, f.userId);
    const text = (client) => client.doc.getText(review ? 'feedback' : 'freeText:1');
    if (!review) a.doc.getText('agentNote').insert(0, 'Shared note');
    text(a).insert(0, 'Owner');
    text(b).insert(0, 'Member');
    await expect.poll(() => text(a).toString()).toContain('Member');
    await expect.poll(() => text(b).toString()).toContain('Owner');
    await a.flush();
    const agreed = text(a).toString();
    expect(text(b).toString()).toBe(agreed);
    const backup = review ? { feedback: agreed } : questionDraft(agreed);
    expect((await f.save(backup)).status).toBe(200);
    // A checkpoint after the last REST save wins on a cold reconnect.
    text(a).insert(0, 'Latest ');
    await a.flush();
    a.close();
    b.close();
    await server.close();
    const restored = await join(await start(), f.userId);
    expect(text(restored).toString()).toBe('Latest ' + agreed);
    if (review) expect((await f.read()).draftFeedback).toBe(agreed);
    else {
      expect(restored.doc.getText('agentNote').toString()).toBe('Shared note');
      expect((await f.read()).draftAnswer).toEqual(questionDraft(agreed));
    }
    const checkpoint = await store.get(docName);
    expect(checkpoint.snapshotKey).toBeTruthy();
    const answer = review
      ? { decision: 'request-changes', feedback: text(restored).toString() }
      : 'done';
    const input = review ? { answer, status: 'rejected' } : { answer };
    expect((await f.call(f.path + '/answer', 'POST', input)).status).toBe(200);
    expect((await access.lookup(target)).read).toBe(false);
    text(restored).insert(0, 'late');
    await expect.poll(() => restored.ws.readyState).toBe(3);
    expect(await store.load(await store.get(docName))).toBeNull();
    await expect(
      store.save(checkpoint, Buffer.from('late edit'), Date.now()),
    ).rejects.toMatchObject({
      code: 'CONDITION_FAILED',
    });
    const { cleanupGateDrafts } = host.controllerActivities.intentWorkflow;
    const remove = vi
      .spyOn(host.blobs, 'remove')
      .mockRejectedValueOnce(new Error('storage unavailable'));
    await expect(cleanupGateDrafts()).rejects.toMatchObject({ code: 'GATE_DRAFT_CLEANUP_PENDING' });
    expect((await store.get(docName)).snapshotKey).toBe(checkpoint.snapshotKey);
    await cleanupGateDrafts();
    await cleanupGateDrafts();
    expect(remove).toHaveBeenCalledTimes(2);
    expect(await store.get(docName)).not.toHaveProperty('snapshotKey');
    await expect(store.load(checkpoint)).rejects.toMatchObject({ statusCode: 404 });
    await expect(
      store.claim({ ...checkpoint, leaseToken: randomUUID() }, Date.now()),
    ).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
    expect((await f.read()).answer).toEqual(answer);
    if (review) {
      await f.step();
      await f.step();
      expect(f.dispatch.mock.calls.at(-1)[0]).toMatchObject({
        validationRound: 1,
        resumeHumanTaskId: f.humanTaskId,
      });
    }
  },
);

it('binds selected files to the submitted question and preserves them on the immutable answer', async ({
  onTestFinished,
}) => {
  const f = await questionFiles(onTestFinished);
  expect((await f.call(f.resource)).body.intent.gateAttachmentsSupported).toBe(true);
  expect((await f.reserve(2)).status).toBe(400);
  expect((await f.reserve(0, api(other, true, f.host))).status).toBe(403);
  const a = await f.upload(1);
  const b = await f.upload();
  const { attachments, attachmentRevision } = (await f.call(f.path)).body;
  expect(attachmentRevision).toBe(2);
  expect(attachments).toContainEqual(
    expect.objectContaining({
      humanTaskId: f.humanTaskId,
      attachmentId: a.attachmentId,
      questionIndex: 1,
    }),
  );
  expect((await f.call(f.base)).body.attachments).toEqual([]);
  expect((await f.answer([a.attachmentId, a.attachmentId])).status).toBe(400);
  expect((await f.answer([a.attachmentId, randomUUID()])).status).toBe(409);
  expect((await f.call(f.path)).body.attachments).toHaveLength(2);
  const responses = await Promise.all([f.answer([a.attachmentId]), f.answer([a.attachmentId])]);
  expect(responses.map((r) => r.status).toSorted()).toEqual([200, 409]);
  const answer = responses.find((r) => r.status === 200).body;
  expect(answer.attachments).toMatchObject([
    { attachmentId: a.attachmentId, stageAttempt: 0, questionIndex: 1 },
  ]);
  expect((await f.signals()).filter((s) => s.signal_name === 'human-task-answered')).toHaveLength(
    1,
  );
  expect((await f.call(f.base)).body.attachments).toEqual(answer.attachments);
  expect((await f.call(f.base + '?download=' + b.attachmentId)).status).toBe(404);
  expect((await f.reserve()).status).toBe(409);
  f.advance(86400001);
  await f.host.controllerActivities.intentWorkflow.files.cleanup();
  const info = await f.call(f.base + '?download=' + a.attachmentId);
  expect((await f.call(info.body.url)).body.toString()).toBe('notes');
  expect(JSON.stringify(answer)).not.toContain('"ref":');
});

it('rejects stale gate removals, expired uploads and writes after cancellation', async ({
  onTestFinished,
}) => {
  const f = await questionFiles(onTestFinished);
  const file = await f.upload(0);
  const remove = (revision) =>
    f.call(
      f.base +
        '/' +
        file.attachmentId +
        '?humanTaskId=' +
        f.humanTaskId +
        '&attachmentRevision=' +
        revision,
      'DELETE',
    );
  expect((await remove(0)).status).toBe(409);
  expect((await remove(1)).status).toBe(200);
  expect((await f.answer([file.attachmentId])).status).toBe(409);
  const stale = await f.upload();
  f.advance(86400001);
  expect((await f.answer([stale.attachmentId])).status).toBe(409);
  expect((await f.call(f.path)).body.attachments).toEqual([]);
  const [late] = (await f.reserve()).body.uploads;
  expect((await f.post('cancel')).status).toBe(200);
  expect((await f.call(late.url, 'PUT', 'notes', late.contentType)).status).toBe(409);
});

it('keeps simultaneous lane files separate and removes retired attempts from worker inputs on rewind', async ({
  onTestFinished,
}) => {
  const f = await hostedLanes({ reviewBuild: true });
  const { host } = await fileHost(onTestFinished);
  const call = api(f.userId, true, host);
  const files = f.resource + '/attachments';
  await f.answer('approve', 'a');
  await f.answer('approve');
  await f.answer('gated');
  const branches = f.dispatch.mock.calls.slice(-2).map(([c]) => c);
  await Promise.all(branches.map((c) => f.complete(c)));
  await f.drive();
  const b = await f.pending('b');
  const c = await f.pending('c');
  const reserve = (task) =>
    call(files + '/upload', 'POST', { humanTaskId: task.humanTaskId, attachments: [note] });
  const [file] = (await reserve(b)).body.uploads;
  expect(
    (await call(file.url.replace(b.humanTaskId, c.humanTaskId), 'PUT', 'notes', file.contentType))
      .status,
  ).toBe(404);
  expect((await call(file.url, 'PUT', 'notes', file.contentType)).status).toBe(204);
  expect((await call(files + '?humanTaskId=' + c.humanTaskId)).body.attachments).toEqual([]);
  const approve = (task) =>
    call(f.resource + '/gates/' + task.humanTaskId + '/answer', 'POST', {
      answer: { decision: 'approve' },
      attachmentIds: [file.attachmentId],
    });
  expect((await approve(c)).status).toBe(409);
  expect((await approve(b)).status).toBe(200);
  await f.drive();
  await f.answer('approve', 'c');
  const jobs = f.dispatch.mock.calls.slice(-2).map(([job]) => job);
  const inputs = async (stage) =>
    pinAnswerFiles(
      pool,
      await platform.execution.getExecution(f.scope.intentId),
      stage,
      async (executionId, sk) =>
        (
          await pool.query(
            'SELECT data FROM process_records WHERE execution_id=$1 AND record_key=$2',
            [executionId, sk],
          )
        ).rows[0]?.data,
    );
  const forUnit = (unit) => inputs(jobs.find((job) => job.stage.unitSlug === unit).stage);
  expect(await forUnit('b')).toMatchObject([
    { humanTaskId: b.humanTaskId, attachmentId: file.attachmentId },
  ]);
  expect(await forUnit('c')).toBeUndefined();
  await Promise.all(jobs.map((job) => f.complete(job)));
  await f.drive();
  const rewind = await f.post('rewind', { fromStageId: f.first.stageId });
  expect(rewind.status, rewind.body.error).toBe(202);
  expect((await call(files)).body.attachments).toEqual([]);
  expect(await forUnit('b')).toBeUndefined();
  expect((await call(files + '/' + file.attachmentId + '/content')).body.toString()).toBe('notes');
  expect(
    (await platform.execution.getHumanTask(f.scope.intentId, b.humanTaskId)).attachments,
  ).toMatchObject([{ attachmentId: file.attachmentId }]);
});

it('rechecks the answering member after a Blob write and retires unclaimed content', async ({
  onTestFinished,
}) => {
  const f = await questionFiles(onTestFinished);
  const { projectId } = f.scope;
  const [file] = (await f.reserve(1)).body.uploads;
  let ref;
  f.put.mockImplementationOnce(async (...args) => {
    const stored = await f.blobs.put(...args);
    ref = stored.ref;
    await platform.membership.change({
      spaceId: projectId,
      userId: f.userId,
      actorId: owner,
      role: null,
      before: await platform.membership.get(projectId, f.userId),
      action: 'member-removed',
    });
    return stored;
  });
  expect((await f.call(file.url, 'PUT', 'notes', file.contentType)).status).toBe(403);
  const remaining = api(owner, true, f.host);
  expect((await remaining(f.path)).body.attachments).toEqual([]);
  expect((await remaining(f.base + '?download=' + file.attachmentId)).status).toBe(404);
  f.advance(301000);
  await f.host.controllerActivities.intentWorkflow.files.cleanup();
  await expect(f.blobs.get(f.scope, ref)).rejects.toMatchObject({
    code: 'BLOB_REFERENCE_UNAVAILABLE',
  });
});

it('keeps previously launched hosted runs text-only until a new controller run takes ownership', async ({
  onTestFinished,
}) => {
  const f = await questionFiles(onTestFinished);
  await pool.query("UPDATE executions SET data=data-'gateAttachmentsRunId' WHERE execution_id=$1", [
    f.scope.intentId,
  ]);
  expect((await f.call(f.resource)).body.intent.gateAttachmentsSupported).toBe(false);
  expect((await f.reserve(0)).status).toBe(409);
  expect((await f.answer([randomUUID()])).status).toBe(409);
  expect((await f.answer([])).status).toBe(200);
});
