import { localCollector } from './telemetry-fixture.js';
import { documentHeader } from '../intent-issue-input.js';
import { issueFixture } from './intent-issue-fixture.js';
import { createGitHubIssues } from '../intent-github-issues.js';
import { deliveryFixture } from './intent-delivery-fixture.js';
import { artifact as sampleArtifact } from './artifact-fixture.js';
import { githubFixture } from './intent-github-fixture.js';
import { intentGitBranch } from '../intent-github.js';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdtemp, realpath, rm, mkdir, readdir, writeFile, readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { packageIntentWorker } from '../../../../scripts/package-intent-worker.mjs';
import { hostedIntentEndpoints } from '../azure/intent-routes.js';
import { tmpdir } from 'node:os';
import { npmProject } from './intent-npm-fixture.js';
import { copilotFixture } from './intent-copilot-fixture.js';
import { createIntentCopilotApi } from '../../../azure-broker/intent-copilot.js';
import { join } from 'node:path';
import { BlobServiceClient } from '@azure/storage-blob';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { createDatabase } from '../postgres/database.js';
import { createPostgresPlatform } from '../postgres/index.js';
import { createAzureBlobStore } from '../azure/blob.js';
import { createIntentGatewayHandlers } from '../../../azure-api/intent-gateway-host.js';
import { createServer } from 'node:https';
import { execFileSync } from 'node:child_process';
import { createEngineDataHttp } from '../engine-store-http.js';
import { createAzureIntentDispatcher } from '../../../azure-api/intent-dispatch.js';
import { createIntentWorker } from '../../../agentcore/intent-worker.js';
import { verifyGatewayGrant } from '../../gateway-grant.js';
import { intentFixture } from './intent-fixture.js';

let platform, pool, container;
const githubBindings = [];
const issueAccess = vi.fn();
const issues = createGitHubIssues({
  bindings: githubBindings,
  access: issueAccess,
  origin: 'https://dashboard.invalid',
});
const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const keyId = 'https://test.vault.azure.net/keys/intent/' + randomUUID().replaceAll('-', '');
const publicKeyFor = async (id) => (id === keyId ? publicKey : null);
const servers = new Map();
const destroy = async (id) => {
  const server = servers.get(id);
  if (!server) return;
  servers.delete(id);
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
};
beforeAll(async () => {
  pool = createDatabase({
    provider: 'local',
    connectionString: process.env.PLATFORM_TEST_DATABASE,
  });
  const service = BlobServiceClient.fromConnectionString(process.env.PLATFORM_TEST_BLOB_CONNECTION);
  container = service.getContainerClient('intent-' + randomUUID());
  await container.create();
  platform = await createPostgresPlatform({
    intentLaunch: {
      github: githubBindings,
      issues,
      route: 'c'.repeat(64),
      model: 'selected-model',
      releaseSha256: 'd'.repeat(64),
      oauthClientId: randomUUID(),
    },
    provider: 'local',
    pool,
    binding: {
      provider: 'local',
      adapterVersion: 1,
      schemaVersion: 1,
      workflowHost: 'contract-test',
      workflowVersion: randomUUID(),
      runtimeProfile: 'none',
    },
    blobs: createAzureBlobStore({ service, containerName: container.containerName }),
  });
});
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const id of servers.keys()) await destroy(id);
});
afterAll(async () => {
  await container?.delete();
  await pool?.end();
});

async function setup(copilotCommand, tlsRoot, bundle, stages = [{}, {}], repos) {
  const endpoints = bundle && hostedIntentEndpoints(bundle.env);
  const copilotEndpoint = endpoints?.copilotEndpoint ?? 'https://broker.invalid/api/intent/copilot';
  const provider = copilotCommand
    ? { copilotEndpoint }
    : { modelEndpoint: 'https://model.invalid/v1' };
  const claims = [];
  if (copilotCommand) vi.stubEnv('RUNTIME_MCP_CREDENTIALS', 'gateway_only');
  const f = copilotCommand
    ? await copilotFixture(
        platform,
        pool,
        repos ? [{ produces: ['code-generation-plan'], humanValidation: 'required' }] : undefined,
        repos ? { repos, gitProvider: 'github' } : {},
      )
    : await intentFixture(platform, stages, {
        agentCli: 'codex',
        ...(repos && { repos, gitProvider: 'github' }),
        cliModels: { codex: 'pinned' },
      });
  const engineEndpoint = endpoints?.engineEndpoint ?? 'https://engine.invalid/api/intent/engine';
  const poolOrigin = 'https://intent.region.sessions.azurecontainerapps.io';
  const management = randomUUID();
  const runtimeVersion = bundle?.version ?? randomUUID();
  const requests = [],
    grants = [],
    observations = [],
    errors = [];
  const thread = randomUUID();
  const handlers =
    copilotCommand &&
    createIntentGatewayHandlers({ platform, pool, publicKeyFor, oauthClientId: f.oauthClientId });
  const engine = copilotCommand
    ? handlers.engine
    : createEngineDataHttp({
        ...platform,
        publicKeyFor,
        isRetired: platform.grants.isRetired,
      });
  const broker =
    copilotCommand &&
    createIntentCopilotApi({
      pool,
      binding: platform.binding,
      publicKeyFor,
      secrets: f.secrets,
      oauthClientId: f.oauthClientId,
    });
  const mcpEndpoint = tlsRoot
    ? await startTools(handlers.mcp, errors, tlsRoot)
    : (endpoints?.mcpEndpoint ?? 'https://mcp.invalid/api');
  const gateway = async (url, options) => {
    if (url === copilotEndpoint) {
      const { grant, claim } = JSON.parse(options.body);
      claims.push(claim);
      grants.push(grant);
      const reply = await broker(new Request(url, options));
      if (faults.redemption) throw Error('lost broker reply');
      if (reply.status !== 200) errors.push('redemption ' + reply.status);
      return new Response(reply.body, reply);
    }
    if (url !== engineEndpoint) throw Error('unexpected worker destination');
    const response = await engine(new Request(url, options));
    const value = JSON.parse(response.body);
    if (value.error) errors.push(value.error.code);
    return new Response(response.body, response);
  };
  const execute = vi.fn(async (payload, { store, env }) => {
    const { executionId, stageInstanceId, stageCallbackId, orchestratorRunId, resumeFrom } =
      payload;
    const input = {
      executionId,
      stageInstanceId,
      ownership: { stageInstanceId, stageCallbackId, orchestratorRunId },
    };
    const file = join(payload.workspaceDir, 'work');
    const sessions = join(env.V2_CODEX_STORE_DIR, 'sessions');
    const history = join(sessions, 'rollout-' + thread + '.jsonl');
    const before = await readFile(file, 'utf8').catch(() => null);
    const historyFiles = await readdir(env.V2_CODEX_STORE_DIR);
    observations.push({
      before,
      historyFiles,
      workspace: payload.workspaceDir,
      model: payload.cliModels.codex,
    });
    if (!before) {
      await writeFile(file, 'uncommitted changes');
      await mkdir(sessions);
      await writeFile(
        history,
        JSON.stringify({ type: 'session_meta', payload: { id: thread } }) + '\n',
      );
      await store.updateStageState({
        ...input,
        state: 'RUNNING',
        cli: 'codex',
        cliSessionId: thread,
      });
      await store.createHumanTask({
        ...input,
        orchestratorRunId,
        kind: 'question',
        prompt: 'Which branch?',
      });
      return { ok: true, stageInstanceId, state: 'WAITING_FOR_HUMAN' };
    }
    if (resumeFrom) {
      const task = await store.getHumanTask(executionId, resumeFrom);
      const saved = await store.resumeStageRow(input);
      observations.at(-1).thread = saved.cliSessionId;
      await writeFile(file, before + ' ' + task.answer.decision);
    }
    await store.updateStageState({ ...input, state: 'SUCCEEDED' });
    return { ok: true, state: 'SUCCEEDED', stageInstanceId };
  });
  const faults = {};
  const fetcher = async (raw, options) => {
    const url = new URL(raw);
    const id = url.searchParams.get('identifier');
    if (
      url.origin !== poolOrigin ||
      options.headers.Authorization !== 'Bearer ' + management ||
      options.redirect !== 'error'
    )
      throw Error('wrong pool');
    const path = url.pathname;
    requests.push({ id, path });
    if (path === '/.management/stopSession') {
      if (faults.stop) return new Response(null, { status: 503 });
      await destroy(id);
      return new Response(null, { status: 204 });
    }
    if (path === '/intent/challenge' && !servers.has(id)) {
      const server = bundle
        ? await bundle.loadIntentWorker(bundle.env, { fetcher: gateway })
        : createIntentWorker({
            verificationKey: publicKey,
            engineEndpoint,
            ...provider,
            mcpEndpoint,
            runtimeVersion,
            execute: tlsRoot ? undefined : execute,
            fetcher: gateway,
            copilotCommand,
            prepareRuntime: copilotCommand
              ? undefined
              : async ({ grant }) => {
                  grants.push(grant);
                  return { token: randomUUID(), expiresAt: Date.now() + 30000 };
                },
          });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      servers.set(id, server);
    }
    if (!servers.has(id)) throw Error('session lost');
    const headers = new Headers(options.headers);
    headers.delete('authorization');
    const response = await fetch('http://127.0.0.1:' + servers.get(id).address().port + path, {
      ...options,
      headers,
    });
    if (
      faults.cancelAtResult &&
      path === '/intent/result' &&
      (await response.clone().json()).state === 'COMPLETE'
    ) {
      await f.intent.cancel(f.scope);
    }
    if (path === '/intent/check' && faults.check) {
      const responseBody = await response.json();
      if (faults.check === 'lost') throw Error('lost verifier reply');
      if (faults.check === 'wrong_lock')
        return Response.json({ ...responseBody, lockSha256: '0'.repeat(64) });
      if (faults.check === 'swapped')
        return Response.json({ ...responseBody, dispatchId: '0'.repeat(64) });
    }
    if (faults.start && path === '/intent/start') {
      await response.body.cancel();
      throw Error('lost start reply');
    }
    return response;
  };
  const blobs = {
    ...platform.blobs,
    put: async (...args) => {
      if (tlsRoot) {
        const { checkpoint } = JSON.parse(args[1]);
        expect(checkpoint.entries.some(([name]) => name.startsWith('workspace/.aidlc/'))).toBe(
          false,
        );
        const entry = checkpoint.entries.find(([name]) => name === 'conversation/copilot.json');
        if (entry) {
          const { events } = JSON.parse(Buffer.from(entry[2], 'base64'));
          const observation = events.findLast((event) => event.type === 'fixture.observation');
          if (observation) observations.push(observation.data);
        }
      }
      const ref = await platform.blobs.put(...args);
      if (faults.upload) {
        await destroy(requests.at(-1).id);
        throw Error('lost upload reply');
      }
      return ref;
    },
  };
  const options = {
    platform,
    blobs,
    poolOrigin,
    taskHub: { name: 'IntentHub', account: 'intenttest' },
    engineEndpoint,
    ...provider,
    mcpEndpoint,
    runtimeVersion,
    fetcher,
    credential: { getToken: async () => ({ token: management }) },
    keyId,
    sign: (bytes) => sign('sha256', bytes, privateKey),
  };
  const make = (overrides) => createAzureIntentDispatcher({ ...options, ...overrides });
  const dispatcher = make();
  f.scope.route = dispatcher.route;
  f.dispatch.mockImplementation(dispatcher);
  f.dispatch.integrate = dispatcher.integrate;
  const tick = async (overrides) => {
    await pool.query(
      "UPDATE process_records SET data=data || $2::jsonb WHERE execution_id=$1 AND record_key LIKE 'INTENT_JOB#%' AND data->>'state'<>'done'",
      [f.executionId, { availableAt: '2000-01-01' }],
    );
    return make(overrides).reconcile();
  };
  return {
    ...f,
    claims,
    tick,
    make,
    requests,
    observations,
    execute,
    grants,
    errors,
    faults,
    management,
  };
}

it.for([
  'test_failed',
  'build_failed',
  'protected',
  'lost',
  'swapped',
  'changed_manifest',
  'changed_lock',
  'wrong_lock',
])(
  'checks both projects before any publication and handles %s',
  async (failure, { onTestFinished }) => {
    const repos = ['sample/one', 'sample/two'];
    const f = await setup(undefined, undefined, undefined, [{}], repos);
    const packages = ['changed_manifest', 'changed_lock', 'wrong_lock'].includes(failure)
      ? npmProject(['strip-ansi']).files()
      : undefined;
    const github = await githubFixture(f.scope.projectId, repos, {
      ...packages,
      'src/value.ts': 'export const value: number = 0;',
      'test/value.test.ts':
        'import {value} from "../src/value.js"; export function testValue(){return value===1;}',
    });
    onTestFinished(github.cleanup);
    for (const b of github.bindings) b.checks = packages ? 'typescript-npm-v1' : 'typescript-v1';
    githubBindings.push(...github.bindings);
    f.dispatch.repository = f.make({ githubAccess: github.access }).repository;
    f.execute.mockImplementation(async (payload, { store }) => {
      const { workspaceDir, executionId, stageInstanceId, stageCallbackId, orchestratorRunId } =
        payload;
      for (const [index, repo] of repos.entries()) {
        const value =
          index === 0
            ? '1'
            : failure === 'build_failed'
              ? '"private-code"'
              : failure === 'test_failed'
                ? '2'
                : '1';
        await writeFile(
          join(workspaceDir, repo, 'src/value.ts'),
          'export const value: number = ' + value + ';',
        );
        if (index && failure.startsWith('changed_')) {
          // Even a semantically identical replacement must not bypass the seed pin.
          const name = failure === 'changed_lock' ? 'package-lock.json' : 'package.json';
          await writeFile(join(workspaceDir, repo, name), packages[name] + '\n');
        }
        if (index && failure === 'protected')
          await writeFile(
            join(workspaceDir, repo, 'test/value.test.ts'),
            'export function testValue(){return true;}',
          );
      }
      await store.updateStageState({
        executionId,
        stageInstanceId,
        ownership: { stageInstanceId, stageCallbackId, orchestratorRunId },
        state: 'SUCCEEDED',
      });
      return { ok: true, state: 'SUCCEEDED', stageInstanceId };
    });
    const advance = async () => {
      for (let n = 0; n < 20; n++) {
        const { state } = await f.step();
        if (state !== 'RUNNING') return state;
      }
      throw Error('Did not settle');
    };
    await f.start();
    expect(await advance()).toBe('WAITING');
    expect(await f.tick()).toBe('pending');
    await vi.waitFor(async () => expect(await f.tick()).toBe('stopped'), { timeout: 5000 });
    if (['lost', 'swapped', 'wrong_lock'].includes(failure)) f.faults.check = failure;
    const state = await advance();
    expect(github.writes).toEqual([]);
    expect(github.fetchImpl.mock.calls.every(([, init]) => init.method === 'GET')).toBe(true);
    expect(f.dispatch).toHaveBeenCalledOnce();
    if (failure === 'lost') {
      expect(state).toBe('WAITING');
      expect((await f.read()).hostedGitRecovery.operation).toBe('check');
      delete f.faults.check;
      expect(await advance()).toBe('SUCCEEDED');
      expect(github.writes).toHaveLength(2);
      const ids = f.requests.filter((r) => r.path === '/intent/check').map((r) => r.id);
      expect(new Set(ids).size).toBe(3);
      const remote = deliveryFixture(github);
      const { reconcileDelivery } = f.make({ githubAccess: remote.access });
      for (let i = 0; i < repos.length; i++) expect(await reconcileDelivery()).toBe('done');
      expect(remote.pulls).toHaveLength(2);
      for (const pull of remote.pulls) remote.merge(pull);
      await deliveryDue(f);
      for (let i = 0; i < 8; i++) if ((await reconcileDelivery()) === 'idle') break;
      expect(remote.deleted).toHaveLength(2);
      expect(
        ids.every((id) =>
          f.requests.some((r) => r.id === id && r.path === '/.management/stopSession'),
        ),
      ).toBe(true);
    } else {
      expect(state).toBe('FAILED');
      expect(await advance()).toBe('FAILED');
      const { rows } = await pool.query(
        "SELECT data FROM process_records WHERE execution_id=$1 AND starts_with(record_key,'INTENT_CHECK#')",
        [f.executionId],
      );
      expect(JSON.stringify(rows)).not.toContain('private-code');
      if (failure.endsWith('_failed'))
        expect(rows.map(({ data }) => data.report.result.status).toSorted()).toEqual(
          [failure, 'passed'].toSorted(),
        );
    }
  },
);

it('rejects an altered transitive package before dispatching an author', async ({
  onTestFinished,
}) => {
  const repos = ['sample/price'];
  const f = await setup(undefined, undefined, undefined, [{}], repos);
  const fixture = npmProject(['strip-ansi']);
  fixture.lock.packages['node_modules/ansi-regex'].integrity = 'sha512-unreviewed';
  const github = await githubFixture(f.scope.projectId, repos, {
    ...fixture.files(),
    'src/a.ts': 'export const n=1;',
    'test/a.test.ts': 'export function testA(){return true;}',
  });
  onTestFinished(github.cleanup);
  github.bindings[0].checks = 'typescript-npm-v1';
  githubBindings.push(...github.bindings);
  f.dispatch.repository = f.make({ githubAccess: github.access }).repository;
  await f.start();
  expect(await f.step()).toEqual({ state: 'FAILED' });
  expect(f.dispatch).not.toHaveBeenCalled();
  expect(f.requests).toEqual([]);
  expect(github.writes).toEqual([]);
});

it('stops an unsupported pinned source without queuing workers or retrying GitHub', async ({
  onTestFinished,
}) => {
  const repos = ['sample/app'];
  const f = await setup(undefined, undefined, undefined, [{}], repos);
  const github = await githubFixture(f.scope.projectId, repos);
  onTestFinished(github.cleanup);
  githubBindings.push(...github.bindings);
  f.dispatch.repository = f.make({ githubAccess: github.access }).repository;
  github.faults.truncated = true;
  await f.start();
  const attempts = github.fetchImpl.mock.calls.length;
  expect(await f.step()).toEqual({ state: 'FAILED' });
  expect((await f.read()).failureReason).toContain('cannot be safely checkpointed');
  expect(github.fetchImpl).toHaveBeenCalledTimes(attempts);
  expect(github.writes).toEqual([]);
  expect(f.dispatch).not.toHaveBeenCalled();
  expect(await f.tick()).toBe('idle');
});

it('recovers an uploaded park after session loss and resumes with a new grant and the same thread', async () => {
  const f = await setup();
  await f.start();
  expect(f.requests).toHaveLength(0);
  expect(await f.tick({ runtimeVersion: 'other' })).toBe('idle');
  await expect(f.make({ runtimeVersion: 'other' })(f.call())).rejects.toMatchObject({
    code: 'CONDITION_FAILED',
  });
  f.faults.start = true;
  expect(await f.tick()).toBe('retry');
  f.faults.start = false;
  f.faults.upload = true;
  await vi.waitFor(async () => expect(await f.tick(), f.errors.join()).toBe('retry'), {
    interval: 20,
  });
  expect(servers.size).toBe(0);
  expect(await f.step()).toEqual({ state: 'WAITING' });
  f.faults.upload = false;
  f.faults.stop = true;
  const requestsBefore = f.requests.length;
  expect(await f.tick()).toBe('retry');
  expect(f.requests.slice(requestsBefore).map((r) => r.path)).toEqual(['/.management/stopSession']);
  f.faults.stop = false;
  expect(await f.tick()).toBe('stopped');
  expect(f.execute).toHaveBeenCalledOnce();
  await expect(
    verifyGatewayGrant(f.grants[0], { publicKeyFor, isRetired: platform.grants.isRetired }),
  ).rejects.toMatchObject({ code: 'GATEWAY_GRANT_RETIRED' });
  await f.answer('main');
  for (let i = 0; i < 2; i++) {
    expect(await f.step()).toEqual({ state: 'RUNNING' });
    await f.step();
    expect(await f.tick()).toBe('pending');
    await vi.waitFor(async () => expect(await f.tick(), f.errors.join()).toBe('stopped'), {
      interval: 20,
    });
  }
  expect(await f.step()).toEqual({ state: 'SUCCEEDED' });
  expect(f.observations).toMatchObject([
    { before: null, historyFiles: [], model: 'pinned' },
    { before: 'uncommitted changes', historyFiles: ['sessions'], thread: expect.any(String) },
    { before: 'uncommitted changes main', historyFiles: [] },
  ]);
  expect(new Set(f.observations.map((o) => o.workspace)).size).toBe(3);
  expect(new Set(f.requests.filter((r) => r.path === '/intent/start').map((r) => r.id)).size).toBe(
    3,
  );
  expect(new Set(f.grants).size).toBe(3);
  expect(f.errors).toEqual([]);
  const rows = await pool.query(
    "SELECT data FROM process_records WHERE execution_id=$1 AND record_key LIKE 'INTENT%'",
    [f.executionId],
  );
  for (const secret of [...f.grants, f.management, 'uncommitted changes'])
    expect(JSON.stringify(rows.rows)).not.toContain(secret);
});

it('fails closed before a new start when the pinned Blob version is missing', async ({
  onTestFinished,
}) => {
  const collector = await localCollector(onTestFinished);
  const telemetry = collector.host('aidlc-intent-controller');
  const f = await setup();
  await f.start();
  expect(await f.tick({ telemetry })).toBe('pending');
  await vi.waitFor(async () => expect(await f.tick({ telemetry })).toBe('stopped'), {
    interval: 10,
  });
  const run = (
    await pool.query('SELECT data FROM process_records WHERE execution_id=$1 AND record_key=$2', [
      f.executionId,
      'INTENT#' + f.scope.orchestratorRunId,
    ])
  ).rows[0].data;
  await platform.blobs.remove(f.scope, run.checkpoint.ref);
  await f.answer('main');
  await f.step();
  await f.step();
  expect(await f.tick({ telemetry })).toBe('stopped');
  expect(await f.step()).toEqual({ state: 'FAILED' });
  expect(f.requests.filter((r) => r.path === '/intent/start')).toHaveLength(1);
  expect(f.execute).toHaveBeenCalledOnce();
  expect(await f.tick({ telemetry })).toBe('idle');
  await collector.shutdown();
  expect(collector.operations('intent.worker')).toMatchObject({ stopped: 1, error: 1 });
  expect(collector.histogram('aidlc_worker_duration')).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ outcome: 'waiting', count: 1 }),
      expect.objectContaining({ outcome: 'error', count: 1 }),
    ]),
  );
});

it('rechecks cancellation between signing and sending, then retries cleanup without starting', async () => {
  const f = await setup();
  await f.start();
  const cancelOnProof = async (bytes) => {
    if (bytes.toString().startsWith('aidlc.intent.session.v1\nstart'))
      await f.intent.cancel(f.scope);
    return sign('sha256', bytes, privateKey);
  };
  f.faults.stop = true;
  expect(await f.tick({ sign: cancelOnProof })).toBe('retry');
  expect(await f.step()).toEqual({ state: 'CANCELLED' });
  f.faults.stop = false;
  expect(await f.tick()).toBe('stopped');
  expect(f.requests.map((r) => r.path)).toEqual([
    '/intent/challenge',
    '/.management/stopSession',
    '/.management/stopSession',
  ]);
  expect(f.execute).not.toHaveBeenCalled();
  expect(servers.size).toBe(0);
});

it('retains the original reservation on a signing outage and stops a retired worker without collecting its results', async () => {
  const f = await setup();
  await f.start();
  const outage = async (bytes) => {
    if (bytes.toString().startsWith('aidlc.intent.session.v1\nstart')) throw new Error('offline');
    return sign('sha256', bytes, privateKey);
  };
  expect(await f.tick({ sign: outage })).toBe('retry');
  expect(await f.tick()).toBe('pending');
  await vi.waitFor(() => expect(f.grants).toHaveLength(1));
  const { grantId } = await verifyGatewayGrant(f.grants[0], { publicKeyFor });
  await platform.grants.retireGrant({ grantId });
  expect(await f.tick()).toBe('stopped');
  expect(await f.step()).toEqual({ state: 'FAILED' });
  expect(new Set(f.requests.map((r) => r.id)).size).toBe(1);
  expect(f.requests.map((r) => r.path)).toEqual([
    '/intent/challenge',
    '/intent/challenge',
    '/intent/start',
    '/.management/stopSession',
  ]);
});

it('declines unsafe controller configuration', async () => {
  const f = await setup();
  for (const change of [
    { poolOrigin: 'https://invalid.example' },
    { engineEndpoint: 'http://engine.invalid/' },
    { keyId: 'https://test.vault.azure.net/keys/latest' },
    { credential: {} },
    { copilotEndpoint: 'https://broker.invalid/api/intent/copilot' },
  ])
    expect(() => f.make(change)).toThrow();
});

it('never contacts the pool after a queued cancellation', async () => {
  const f = await setup();
  await f.start();
  await f.intent.cancel(f.scope);
  expect(await f.tick()).toBe('stopped');
  expect(await f.tick()).toBe('idle');
  expect(f.requests).toHaveLength(0);
});

it('does not publish an upload reservation when cancellation wins during collection', async () => {
  const f = await setup();
  await f.start();
  f.faults.cancelAtResult = true;
  expect(await f.tick()).toBe('pending');
  await vi.waitFor(async () => expect(await f.tick()).toBe('stopped'), { interval: 10 });
  expect(await f.step()).toEqual({ state: 'CANCELLED' });
  const rows = await pool.query(
    "SELECT data FROM process_records WHERE execution_id=$1 AND record_key LIKE 'INTENT_JOB#%'",
    [f.executionId],
  );
  expect(rows.rows[0].data).not.toHaveProperty('reservation');
  expect(rows.rows[0].data).not.toHaveProperty('checkpoint');
  expect(servers.size).toBe(0);
});

// Trust an ephemeral loopback certificate only in the test's bridge process.
async function startTools(tools, errors, root) {
  const ca = join(root, 'loopback.crt');
  const key = join(root, 'loopback.key');
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=localhost',
      '-addext',
      'subjectAltName=IP:127.0.0.1',
      '-keyout',
      key,
      '-out',
      ca,
    ],
    { stdio: 'ignore' },
  );
  vi.stubEnv('NODE_EXTRA_CA_CERTS', ca);
  const server = createServer(
    { key: await readFile(key), cert: await readFile(ca) },
    async (req, res) => {
      // Only the trusted proxy with a materialized directory can opt in.
      if (req.headers[documentHeader] === '1') server.documentRequests++;
      const reply = await tools(
        new Request('https://127.0.0.1' + req.url, {
          method: req.method,
          headers: req.headers,
          body: req,
          duplex: 'half',
        }),
      );
      if (reply.status !== 200) errors.push('tool ' + reply.status);
      res.writeHead(reply.status, reply.headers);
      res.end(reply.body);
    },
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  server.documentRequests = 0;
  servers.set('tools', server);
  return 'https://127.0.0.1:' + server.address().port + '/api/intent/mcp';
}

it('rejects a GitHub code generation plan without a pinned check profile before scheduling', async () => {
  const repo = 'sample/legacy';
  const f = await copilotFixture(platform, pool, [{ produces: ['code-generation-plan'] }], {
    repos: [repo],
    gitProvider: 'github',
  });
  githubBindings.push({
    projectId: f.scope.projectId,
    repo,
    repositoryId: 123,
    installationId: 456,
    baseBranch: 'main',
  });
  await expect(f.start()).rejects.toThrow(/build and test profile/);
  expect(f.dispatch).not.toHaveBeenCalled();
});

it('rejects hosted code generation without a bound repository before scheduling', async () => {
  const f = await copilotFixture(platform, pool, [{ produces: ['code-generation-plan'] }]);
  await expect(f.start()).rejects.toMatchObject({ code: 'UNSUPPORTED_INTENT_PLAN' });
  expect(f.dispatch).not.toHaveBeenCalled();
});

it.for([false, 'typescript-v1', 'typescript-npm-v1'])(
  'resumes isolated Copilot with rotated user material and hosted GitHub %s',
  async (hosted, { onTestFinished }) => {
    const root = await mkdtemp(join(tmpdir(), 'intent-command-'));
    try {
      const command = join(root, 'copilot');
      const cli = new URL('../../../agentcore/test/intent-copilot-cli.mjs', import.meta.url);
      await writeFile(
        command,
        '#!' + process.execPath + '\nimport(' + JSON.stringify(cli.href) + ');',
        { mode: 0o700 },
      );
      const repo = 'sample/service';
      const packages =
        hosted === 'typescript-npm-v1' ? npmProject(['strip-ansi']).files() : undefined;
      const f = await setup(command, root, undefined, undefined, hosted ? [repo] : undefined);
      const github =
        hosted &&
        (await githubFixture(f.scope.projectId, [repo], {
          ...packages,
          readme: repo + ' readme',
          'src/response.ts': 'export const response: string = "todo";',
          'test/response.test.ts':
            (packages ? 'import strip from "strip-ansi";' : 'const strip=(s:string)=>s;') +
            'import { response } from "../src/response.js"; export function testAnswer(){ return strip(response) === "answered on main"; }',
        }));
      if (hosted) {
        onTestFinished(github.cleanup);
        github.bindings[0].checks = hosted;
        githubBindings.push(...github.bindings);
        const attachmentId = randomUUID();
        const bytes = Buffer.from('private issue reference');
        const file = {
          attachmentId,
          filename: 'sample notes.txt',
          mimeType: 'text/plain',
          size: bytes.length,
        };
        const stored = await platform.blobs.put(f.scope, bytes, { objectId: attachmentId });
        const sk = 'ISSUE-FILE#' + attachmentId;
        await pool.query(
          'INSERT INTO process_records(execution_id,record_key,data) VALUES($1,$2,$3)',
          [
            f.executionId,
            sk,
            { executionId: f.executionId, sk, projectId: f.scope.projectId, file, ...stored },
          ],
        );
        await pool.query('UPDATE executions SET data=data || $2::jsonb WHERE execution_id=$1', [
          f.executionId,
          { attachments: [file] },
        ]);
        f.dispatch.repository = f.make({ githubAccess: github.access }).repository;
      }
      const drive = async () => {
        for (let i = 0; i < 12; i++) {
          const outcome = await f.step();
          if (outcome.state !== 'RUNNING') return outcome;
        }
        throw new Error('Controller failed to settle');
      };
      await f.start();
      if (hosted) expect(await drive()).toEqual({ state: 'WAITING' });
      const collect = async () => {
        expect(await f.tick()).toBe('pending');
        await vi.waitFor(async () => expect(await f.tick()).toBe('stopped'), {
          interval: 25,
          timeout: 5000,
        });
      };
      await collect();
      if (hosted) expect(servers.get('tools').documentRequests).toBeGreaterThan(0);
      expect(f.errors).toEqual([]);
      expect(f.observations).toHaveLength(1);
      expect(await f.step()).toEqual({ state: 'WAITING' });
      if (hosted) expect(github.writes).toEqual([]);
      await f.connect(1);
      if (hosted) {
        // This fixture schedules an already-created execution. Supply the
        // run capability and pending gate file normally created by the API.
        const { pendingHumanTaskId: humanTaskId } = await f.read();
        const attachmentId = randomUUID();
        const bytes = Buffer.from('private answer reference');
        const file = {
          attachmentId,
          filename: 'answer.txt',
          mimeType: 'text/plain',
          size: bytes.length,
          humanTaskId,
          stageAttempt: 0,
          questionIndex: 0,
        };
        const stored = await platform.blobs.put(f.scope, bytes, { objectId: attachmentId });
        const sk = 'ISSUE-FILE#' + attachmentId;
        const gateRunId = f.scope.orchestratorRunId;
        await pool.query(
          'INSERT INTO process_records(execution_id,record_key,data) VALUES($1,$2,$3)',
          [
            f.executionId,
            sk,
            {
              executionId: f.executionId,
              sk,
              projectId: f.scope.projectId,
              gateRunId,
              file,
              ...stored,
              cleanupAfter: new Date(Date.now() + 60000).toISOString(),
            },
          ],
        );
        await pool.query('UPDATE executions SET data=data || $2::jsonb WHERE execution_id=$1', [
          f.executionId,
          { gateAttachmentsRunId: gateRunId },
        ]);
        const result = await f.execution.answerHumanTask(
          {
            executionId: f.executionId,
            humanTaskId,
            status: 'answered',
            answer: { decision: 'main' },
            answeredBy: f.userId,
          },
          {
            projectId: f.scope.projectId,
            intentRoute: f.scope.route,
            attachmentIds: [attachmentId],
          },
        );
        expect(result.gate.attachments).toEqual([file]);
      } else await f.answer('main');
      await f.step();
      await f.step();
      await collect();
      expect(f.errors).toEqual([]);
      if (hosted) {
        expect(await drive()).toEqual({ state: 'WAITING' });
        expect(github.writes).toEqual([]);
        expect(f.requests.filter((r) => r.path === '/intent/check')).toHaveLength(1);
        await f.answer('approve');
      }
      expect(await drive()).toEqual({ state: 'SUCCEEDED' });
      if (hosted) {
        const branch = intentGitBranch(f.scope);
        expect(github.writes).toHaveLength(1);
        expect(github.git(repo, ['ls-tree', '-r', '--name-only', branch])).not.toContain('.aidlc');
        expect(f.observations.map((row) => row.hasReference)).toEqual([true, true]);
        expect(f.observations.map((row) => row.hasAnswerFile)).toEqual([false, true]);
        expect(github.git(repo, ['show', branch + ':readme'])).toBe(repo + ' readme');
        expect(github.git(repo, ['show', branch + ':src/response.ts'])).toContain(
          'answered on main',
        );
        const verified = await pool.query(
          "SELECT data FROM process_records WHERE execution_id=$1 AND starts_with(record_key,'INTENT_CHECK#')",
          [f.executionId],
        );
        expect(verified.rows.map((row) => row.data)).toMatchObject([
          {
            repo,
            profile: hosted,
            report: {
              ...(packages && {
                lockSha256: createHash('sha256')
                  .update(packages['package-lock.json'])
                  .digest('hex'),
              }),
              tree: github.git(repo, ['rev-parse', branch + '^{tree}']),
              diff: { added: 0, deleted: 0, modified: 1 },
              result: { status: 'passed', tests: 1 },
            },
          },
        ]);
        const verifier = f.requests.find((r) => r.path === '/intent/check');
        expect(f.requests.filter((r) => r.id === verifier.id).map((r) => r.path)).toEqual([
          '/intent/challenge',
          '/intent/check',
          '/.management/stopSession',
        ]);
        expect(github.git(repo, ['ls-tree', '-r', '--name-only', branch])).not.toContain(
          'scratch.txt',
        );
        const remote = deliveryFixture(github);
        const dispatcher = f.make({ githubAccess: remote.access });
        const tick = () => dispatcher.reconcileDelivery();
        expect((await dispatcher.queues.github()).depth).toBe(1);
        expect(await tick()).toBe('done');
        expect(await dispatcher.queues.github()).toEqual({ depth: 0, oldestSeconds: 0 });
        expect(remote.pulls).toHaveLength(1);
        remote.merge(remote.pulls[0]);
        await deliveryDue(f);
        expect(await tick()).toBe('done');
        expect(await tick()).toBe('done');
        expect(remote.deleted).toEqual([repo]);
        const sent = JSON.stringify([github.fetchImpl.mock.calls, remote.pulls]);
        for (const token of f.tokens.values()) expect(sent).not.toContain(token);
      }
      const artifact = await platform.knowledge.getArtifactContent(f.scope, {
        artifactId: 'draft',
      });
      expect(artifact).toMatchObject({
        content: '# Plan',
        provenance: { stageInstanceId: f.call().stage.stageInstanceId, executionId: f.executionId },
      });
      expect(await f.execution.getOutputs(f.executionId)).toContainEqual(
        expect.objectContaining({ content: 'Resuming on main' }),
      );
      const [first, next] = f.observations;
      expect(next).toMatchObject({
        sessionId: first.sessionId,
        model: 'selected-model',
        answered: true,
      });
      expect(next.workspaceDir).not.toBe(first.workspaceDir);
      expect(f.observations.map((o) => o.digest)).toEqual(
        [...f.tokens.values()].map((t) => createHash('sha256').update(t).digest('hex')),
      );
      expect(f.secrets.get).toHaveBeenCalledTimes(2);
      expect(new Set(f.claims).size).toBe(2);
      const rows = await pool.query('SELECT data FROM process_records WHERE execution_id=$1', [
        f.executionId,
      ]);
      const records = JSON.stringify(rows.rows);
      for (const secret of [...f.tokens.values(), ...f.claims, ...f.grants])
        expect(records.includes(secret)).toBe(false);
      for (const { workspaceDir } of f.observations)
        await expect(readdir(workspaceDir)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

it.each(['lost reply', 'revoked'])(
  'stops after a %s redemption without launching or retrying Copilot',
  async (mode) => {
    const f = await setup('/unused/copilot');
    await f.start();
    if (mode === 'lost reply') f.faults.redemption = true;
    else await f.revoke();
    expect(await f.tick()).toBe('pending');
    await vi.waitFor(async () => expect(await f.tick()).toBe('stopped'));
    expect(await f.step()).toEqual({ state: 'FAILED' });
    expect(await f.tick()).toBe('idle');
    // Revocation now stops the bootstrap reads before a redemption is attempted.
    expect(f.claims).toHaveLength(mode === 'lost reply' ? 1 : 0);
    expect(f.secrets.get).toHaveBeenCalledTimes(mode === 'lost reply' ? 1 : 0);
    expect(f.execute).not.toHaveBeenCalled();
    expect(servers.size).toBe(0);
  },
);

it('executes a signed stage from the standalone image context with the packaged relay and prompts', async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'intent-package-'));
  try {
    const version = await packageIntentWorker(root);
    const folder = join(root, 'node_modules', '@github', 'copilot-linux-x64');
    await mkdir(folder, { recursive: true });
    const bin = join(root, '.markitdown', 'bin');
    await mkdir(bin, { recursive: true });
    await writeFile(join(bin, 'python'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
    const command = join(folder, 'copilot');
    const cli = new URL(
      '../../../agentcore/test/intent-copilot-cli.mjs?discovery',
      import.meta.url,
    );
    await writeFile(
      command,
      '#!' + process.execPath + '\nimport(' + JSON.stringify(cli.href) + ');',
      { mode: 0o700 },
    );
    const env = {
      INTENT_GATEWAY_ORIGIN: 'https://gateway.azurewebsites.net',
      INTENT_BROKER_ORIGIN: 'https://broker.azurewebsites.net',
      INTENT_SESSION_PUBLIC_KEY: publicKey
        .export({ format: 'der', type: 'spki' })
        .toString('base64'),
      RUNTIME_MCP_CREDENTIALS: 'gateway_only',
    };
    const { loadIntentWorker } = await import(
      /* @vite-ignore */ pathToFileURL(join(root, 'index.js')).href
    );
    const f = await setup(command, undefined, { version, env, loadIntentWorker });
    await f.start();
    expect(await f.tick()).toBe('pending');
    await vi.waitFor(async () => expect(await f.tick()).toBe('stopped'), {
      interval: 25,
      timeout: 5000,
    });
    expect(f.errors).toEqual([]);
    expect(f.secrets.get).toHaveBeenCalledOnce();
    expect(await f.step()).toEqual({ state: 'SUCCEEDED' });
    expect(servers.size).toBe(0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30000);

it('publishes a replay-safe workspace join after verified scoped blob reads', async () => {
  const { scope, make } = await setup();
  const { integrate } = make();
  const save = async (key, files) => {
    const dispatchId = key.repeat(64),
      stageInstanceId = randomUUID();
    const checkpoint = {
      version: 1,
      dispatchId,
      stageInstanceId,
      cli: null,
      cliSessionId: null,
      entries: files.map((name) => ['workspace/' + name, 'file', 'YQ==']),
    };
    const bytes = Buffer.from(
      JSON.stringify({
        dispatchId,
        state: 'COMPLETE',
        checkpoint,
        result: { stageInstanceId, state: 'SUCCEEDED' },
      }),
    );
    return { ...(await platform.blobs.put(scope, bytes)), dispatchId };
  };
  const base = await save('a', []),
    head = await save('b', ['left']),
    lane = await save('c', ['right']);
  const input = { scope, base, head, lane, dispatchId: 'f'.repeat(64), repos: [] };
  const original = await integrate(input);
  expect(original.ok).toBe(true);
  expect(await integrate(input)).toEqual(original);
  const joined = JSON.parse(await platform.blobs.get(scope, original.checkpoint.ref));
  expect(joined.checkpoint.entries.map(([name]) => name)).toEqual([
    'workspace/left',
    'workspace/right',
  ]);
  expect((await integrate({ ...input, lane: { ...lane, sha256: base.sha256 } })).ok).toBe(false);
  expect((await integrate({ ...input, repos: ['repo'] })).ok).toBe(false);
});

async function savePlanSession(store, env, input) {
  const thread = randomUUID(),
    sessions = join(env.V2_CODEX_STORE_DIR, 'sessions');
  await mkdir(sessions);
  await writeFile(
    join(sessions, 'rollout-' + thread + '.jsonl'),
    JSON.stringify({ type: 'session_meta', payload: { id: thread } }) + '\n',
  );
  await store.updateStageState({
    ...input,
    state: 'RUNNING',
    cli: 'codex',
    cliSessionId: thread,
  });
}

function parallelSteps(f) {
  async function settle() {
    for (let i = 0; i < 30; i++) {
      const outcome = await f.step();
      if (outcome.state !== 'RUNNING') return outcome.state;
    }
    throw new Error('Controller failed to settle');
  }
  async function processJobs() {
    for (let i = 0; i < 60; i++) {
      const result = await f.tick();
      if (result === 'idle') return;
      if (result === 'pending') await new Promise((resolve) => setTimeout(resolve, 15));
    }
    throw new Error('Isolated worker did not finish');
  }
  async function publishPlan() {
    const dag = [
      '```yaml',
      'units:',
      ...['a', 'b', 'c'].map((n) => '  - name: ' + n + '\n    depends_on: []'),
      '```',
    ].join('\n');
    await platform.knowledge.createArtifact(f.scope, {
      ...sampleArtifact('dag', f.worker().stageInstanceId, dag),
      artifactType: 'unit-of-work-dependency',
    });
  }
  return { settle, processJobs, publishPlan };
}

it('blocks a failing combined tree even though both parallel lanes passed independently', async ({
  onTestFinished,
}) => {
  const repo = 'sample/parallel';
  const f = await setup(
    undefined,
    undefined,
    undefined,
    [{ produces: ['unit-of-work-dependency'] }, { forEach: 'unit-of-work' }, {}],
    [repo],
  );
  const github = await githubFixture(f.scope.projectId, [repo], {
    'src/b.ts': 'export const b=false;',
    'src/c.ts': 'export const c=false;',
    'test/flags.test.ts':
      'import {b} from "../src/b.js";import {c} from "../src/c.js";export function testExclusive(){return !(b && c);}',
  });
  onTestFinished(github.cleanup);
  github.bindings[0].checks = 'typescript-v1';
  githubBindings.push(...github.bindings);
  const dispatcher = f.make({ githubAccess: github.access });
  f.dispatch.repository = dispatcher.repository;
  f.dispatch.integrate = dispatcher.integrate;
  f.execute.mockImplementation(async (payload, { store, env }) => {
    const {
      workspaceDir,
      executionId,
      stageInstanceId,
      stageCallbackId,
      orchestratorRunId,
      unitSlug,
    } = payload;
    if (!unitSlug)
      await savePlanSession(store, env, {
        executionId,
        stageInstanceId,
        ownership: { stageInstanceId, stageCallbackId, orchestratorRunId },
      });
    if (unitSlug)
      await writeFile(
        join(workspaceDir, 'src', unitSlug + '.ts'),
        'export const ' + unitSlug + '=true;',
      );
    await store.updateStageState({
      executionId,
      stageInstanceId,
      ownership: { stageInstanceId, stageCallbackId, orchestratorRunId },
      state: 'SUCCEEDED',
    });
    return { ok: true, state: 'SUCCEEDED', stageInstanceId };
  });
  const { settle, processJobs, publishPlan } = parallelSteps(f);
  await f.start();
  await settle();
  await processJobs();
  await publishPlan();
  expect(await settle()).toBe('WAITING');
  await f.answer('approve');
  await settle();
  await processJobs();
  expect(await settle()).toBe('WAITING');
  await f.answer('approve');
  await settle();
  await f.answer('autonomous');
  await settle();
  await processJobs();
  expect(await settle()).toBe('FAILED');
  expect((await f.read()).failureReason).toContain('test_failed');
  const { rows } = await pool.query(
    "SELECT data FROM process_records WHERE execution_id=$1 AND starts_with(record_key,'INTENT_CHECK#')",
    [f.executionId],
  );
  const evidence = rows.map((r) => r.data);
  expect(
    evidence.filter((e) => e.target === 'unit' && e.report.result.status === 'passed'),
  ).toHaveLength(3);
  expect(evidence.filter((e) => e.report.result.status === 'test_failed')).toMatchObject([
    { target: 'integrated' },
  ]);
  const branch = intentGitBranch(f.scope);
  const flags = ['b', 'c'].map((name) =>
    github.git(repo, ['show', branch + ':src/' + name + '.ts']),
  );
  expect(flags.filter((text) => text.includes('true'))).toHaveLength(1);
  expect(f.execute).toHaveBeenCalledTimes(4);
}, 30000);

it.for([false, true])(
  'joins signed isolated lanes and restores downstream work with GitHub %s',
  async (hosted, { onTestFinished }) => {
    const repos = hosted ? ['sample/app', 'sample/library'] : undefined;
    const f = await setup(
      undefined,
      undefined,
      undefined,
      [{ produces: ['unit-of-work-dependency'] }, { forEach: 'unit-of-work' }, {}],
      repos,
    );
    const github = hosted && (await githubFixture(f.scope.projectId, repos));
    const branch = intentGitBranch(f.scope);
    const restoreDispatcher = () => {
      const next = f.make({ githubAccess: github.access });
      f.dispatch.integrate = next.integrate;
      f.dispatch.repository = next.repository;
    };
    if (hosted) {
      onTestFinished(github.cleanup);
      github.bindings[0].issueReaderInstallationId = 10;
      githubBindings.push(...github.bindings);
      github.tracker = await seedIssue(f, github.bindings[0]);
      restoreDispatcher();
    }
    const snapshots = new Map();
    f.execute.mockImplementation(async (payload, { store, env }) => {
      const {
        executionId,
        stageInstanceId,
        stageCallbackId,
        orchestratorRunId,
        workspaceDir,
        stageId,
        unitSlug,
      } = payload;
      const ownership = { stageInstanceId, stageCallbackId, orchestratorRunId };
      const input = { executionId, stageInstanceId, ownership };
      const dirs = hosted ? repos.map((r) => join(workspaceDir, r)) : [workspaceDir];
      snapshots.set(
        unitSlug ?? stageId,
        (await readdir(dirs[0]))
          .filter((n) => !['dir', 'dir.txt', 'readme'].includes(n))
          .toSorted(),
      );
      if (hosted) {
        expect(payload.hostedGitHub).toBe(true);
        for (const [i, dir] of dirs.entries())
          expect(await readFile(join(dir, 'readme'), 'utf8')).toBe(repos[i] + ' readme');
      }
      if (unitSlug) {
        expect(payload.sectionIndex).toBe(1);
        const plan = await store.getUnitPlan(executionId);
        expect(plan.units.some((u) => u.slug === unitSlug)).toBe(true);
        for (const dir of dirs) await writeFile(join(dir, unitSlug), unitSlug);
      } else if (stageId === f.placements[0].stageId) {
        await savePlanSession(store, env, input);
        for (const dir of dirs) await writeFile(join(dir, 'plan'), 'reviewed');
      }
      await store.updateStageState({ ...input, state: 'SUCCEEDED' });
      return { ok: true, state: 'SUCCEEDED', stageInstanceId };
    });
    const { settle, processJobs, publishPlan } = parallelSteps(f);
    await f.start();
    if (hosted) expect(await settle()).toBe('WAITING');
    await processJobs();
    await publishPlan();
    expect(await settle()).toBe('WAITING');
    await f.answer('approve');
    await settle();
    await processJobs();
    if (hosted) {
      github.faults.offline = repos[1];
      expect(await settle()).toBe('WAITING');
      expect((await f.read()).hostedGitRecovery).toEqual({
        operation: 'publish',
        repo: repos[1],
        confirmed: 1,
        total: 2,
        canCancel: true,
      });
      const first = github.head(repos[0], branch);
      expect(github.git(repos[0], ['show', first + ':a'])).toBe('a');
      expect(github.git(repos[1], ['ls-tree', '--name-only', branch]).split('\n')).not.toContain(
        'a',
      );
      const writes = github.writes.length;
      expect((await f.execution.getUnit(f.executionId, 1, 'a')).state).toBe('MERGING');
      expect(f.dispatch).toHaveBeenCalledTimes(2);
      restoreDispatcher();
      expect(await settle()).toBe('WAITING');
      expect(github.writes).toHaveLength(writes);
      delete github.faults.offline;
      github.faults.lost = repos[1];
      expect(await settle()).toBe('WAITING');
      expect(github.writes).toHaveLength(writes + 2);
      expect((await f.execution.getUnit(f.executionId, 1, 'a')).state).toBe('MERGING');
      // The first receipt by itself no longer proves that its ref still
      // points to the reviewed commit when the second repo recovers.
      const ref = 'refs/heads/' + branch;
      github.git(repos[0], ['update-ref', ref, github.head(repos[0], 'main')]);
      restoreDispatcher();
      expect(await settle()).toBe('WAITING');
      expect((await f.execution.getUnit(f.executionId, 1, 'a')).state).toBe('MERGING');
      expect(f.dispatch).toHaveBeenCalledTimes(2);
      expect(github.writes).toHaveLength(writes + 2);
      github.git(repos[0], ['update-ref', ref, first]);
      const repository = f.dispatch.repository;
      f.dispatch.repository = async (task) => (task.kind === 'verify' ? [first] : repository(task));
      expect(await settle()).toBe('WAITING');
      expect((await f.execution.getUnit(f.executionId, 1, 'a')).state).toBe('MERGING');
      restoreDispatcher();
      expect(await settle()).toBe('WAITING');
      expect(github.writes).toHaveLength(writes + 2);
      expect(github.head(repos[0], branch)).toBe(first);
      const unit = await f.execution.getUnit(f.executionId, 1, 'a');
      expect(unit.state).toBe('MERGED');
      expect((await f.read()).hostedGitRecovery).toBeNull();
      expect(unit.integrationResults.map((r) => r.repo)).toEqual(repos);
    }
    expect(await settle()).toBe('WAITING');
    await f.answer('approve');
    await settle();
    await f.answer('autonomous');
    await settle();
    await processJobs();
    expect(f.errors).toEqual([]);
    expect(await settle()).toBe('WAITING');
    await processJobs();
    expect(await settle()).toBe('SUCCEEDED');
    expect(snapshots.get('b')).toEqual(['a', 'plan']);
    expect(snapshots.get('c')).toEqual(['a', 'plan']);
    expect(snapshots.get(f.placements[2].stageId)).toEqual(['a', 'b', 'c', 'plan']);
    if (hosted) {
      for (const repo of repos) {
        for (const slug of ['a', 'b', 'c'])
          expect(github.git(repo, ['show', branch + ':' + slug])).toBe(slug);
        expect(github.git(repo, ['rev-list', '--count', 'main'])).toBe('1');
      }
      expect(f.execute).toHaveBeenCalledTimes(5);
      await verifyDelivery(f, github, branch, repos);
    }
  },
  30000,
);

async function verifyDelivery(f, github, branch, repos) {
  const remote = deliveryFixture(github);
  // Rebuild the dispatcher from persisted state for every tick.
  const tracker = github.tracker;
  const access = (...args) =>
    args[2] === 'issues:write' ? tracker.access(...args) : remote.access(...args);
  const tick = () => f.make({ githubAccess: access }).reconcileDelivery();
  const delivery = async () => (await f.execution.getExecutionRecords(f.executionId)).deliveries[0];
  expect(await delivery()).toMatchObject({ phase: 'publishing', status: 'in_progress' });
  expect(await f.intent.reconcileDelivery('other', {})).toBe('idle');
  // Race another controller while the first is exchanging the PR write
  // grant. Once the lease expires only the new owner can POST or save.
  const concurrent = [];
  const staleAccess = async (...args) => {
    if (args[3] === 'write') {
      concurrent.push(await tick());
      await deliveryDue(f);
      concurrent.push(await tick());
    }
    return remote.access(...args);
  };
  await expect(f.make({ githubAccess: staleAccess }).reconcileDelivery()).rejects.toMatchObject({
    code: 'CONDITION_FAILED',
  });
  expect(concurrent).toEqual(['idle', 'done']);
  expect(remote.pulls).toHaveLength(1);
  github.faults.lostCreate = repos[1];
  expect(await tick()).toBe('retry');
  expect(await delivery()).toMatchObject({ phase: 'publishing', status: 'partial' });
  expect((await f.read()).status).toBe('SUCCEEDED');
  expect(remote.pulls).toHaveLength(2);
  expect(await tick()).toBe('idle');
  remote.merge(remote.pulls[0], true);
  remote.pulls[1].state = 'closed';
  await deliveryDue(f);
  expect(await tick()).toBe('done');
  expect(await tick()).toBe('done');
  expect(await delivery()).toMatchObject({
    phase: 'tracking',
    repositories: [{ prState: 'merged' }, { prState: 'closed' }],
  });
  expect(remote.deleted).toEqual([]);
  expect(tracker.writes).toEqual([]);
  tracker.faults.lostComment = true;
  expect(await tick()).toBe('retry');
  expect(tracker.writes).toEqual(['comment']);
  expect(tracker.comments[0].body).toContain(
    'https://dashboard.invalid/space/' + f.scope.projectId + '/intent/' + f.executionId,
  );
  for (const repo of repos) {
    expect(tracker.comments[0].body).toContain('https://github.com/' + repo + '/pull/1');
    expect(tracker.comments[0].body).toContain('https://github.com/' + repo + '/tree/' + branch);
  }
  delete tracker.faults.lostComment;
  tracker.faults.paged = true;
  await deliveryDue(f);
  for (let i = 0; i < 3; i++) expect(await tick()).toBe('done');
  expect((await delivery()).tracker.state).toBe('WAITING_FOR_MERGE');
  expect(tracker.writes).toEqual(['comment']);
  expect(tracker.issue.state).toBe('open');
  remote.merge(remote.pulls[1]);
  await deliveryDue(f);
  expect(await tick()).toBe('done');
  expect(await tick()).toBe('done');
  expect((await delivery()).phase).toBe('cleanup');
  expect(remote.pulls).toHaveLength(2);
  const tip = github.head(repos[1], 'main');
  const previous = github.git(repos[1], ['rev-parse', 'main^']);
  tracker.faults.afterComment = () =>
    github.git(repos[1], ['update-ref', 'refs/heads/main', previous]);
  expect(await tick()).toBe('retry');
  expect(tracker.writes).toEqual(['comment', 'comment']);
  expect(tracker.issue.state).toBe('open');
  delete tracker.faults.afterComment;
  github.git(repos[1], ['update-ref', 'refs/heads/main', tip]);
  await deliveryDue(f);
  expect(await tick()).toBe('done');
  expect(await tick()).toBe('done');
  tracker.faults.lostClose = true;
  expect(await tick()).toBe('retry');
  expect(remote.deleted).toEqual([]);
  expect(tracker.comments[1].body).toContain('All delivery pull requests have merged');
  await deliveryDue(f);
  for (let i = 0; i < 3; i++) expect(await tick()).toBe('done');
  expect((await delivery()).tracker.state).toBe('COMPLETED');
  expect(tracker.writes).toEqual(['comment', 'comment', 'close']);
  const unrelated = branch + '--s1-unit-other';
  github.git(repos[0], ['update-ref', 'refs/heads/' + unrelated, github.head(repos[0], branch)]);
  github.faults.lostDelete = repos[0];
  expect(await tick()).toBe('retry');
  expect(await tick()).toBe('done');
  expect(await delivery()).toMatchObject({
    phase: 'cleanup',
    repositories: [{ cleanup: 'retry' }, { cleanup: 'removed' }],
  });
  await deliveryDue(f);
  expect(await tick()).toBe('done');
  expect(await tick()).toBe('idle');
  expect(await delivery()).toMatchObject({
    phase: 'complete',
    repositories: [{ cleanup: 'removed' }, { cleanup: 'removed' }],
  });
  expect(remote.deleted).toEqual(repos);
  expect(github.head(repos[0], unrelated)).toBe(remote.pulls[0].head.sha);
  github.git(repos[0], ['update-ref', '-d', 'refs/heads/' + unrelated]);
  for (const repo of repos) {
    expect(github.head(repo, branch)).toBeNull();
    expect(github.git(repo, ['for-each-ref', '--format=%(refname)'])).toBe('refs/heads/main');
    expect(github.git(repo, ['show', 'main:c'])).toBe('c');
  }
}

function deliveryDue(f) {
  return pool.query(
    "UPDATE process_records SET data=data || $2::jsonb WHERE execution_id=$1 AND record_key LIKE 'DELIVERY#%'",
    [f.executionId, { availableAt: '2000-01-01' }],
  );
}

// The lower-level schedule fixture starts from an existing execution. Give
// it the same source pin as a configured dashboard draft.
async function seedIssue(f, binding) {
  const tracker = issueFixture(binding);
  issueAccess.mockImplementation(tracker.access);
  const project = { id: f.scope.projectId, gitRepo: binding.repo };
  const pin = await issues.pin(project, {
    bindingId: issues.trackers(project)[0].id,
    resourceId: '7',
    resourceType: 'issue',
  });
  await pool.query('UPDATE executions SET data=data || $2::jsonb WHERE execution_id=$1', [
    f.executionId,
    { source: pin.source },
  ]);
  await pool.query(
    "INSERT INTO process_records(execution_id,record_key,data) VALUES($1,'INTENT_ISSUE',$2)",
    [f.executionId, { sk: 'INTENT_ISSUE', executionId: f.executionId, ...pin }],
  );
  return tracker;
}
