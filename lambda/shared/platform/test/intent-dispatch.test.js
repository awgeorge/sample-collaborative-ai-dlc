import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdtemp, rm, mkdir, readdir, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { copilotFixture } from './intent-copilot-fixture.js';
import { createIntentCopilotApi } from '../../../azure-broker/intent-copilot.js';
import { join } from 'node:path';
import { BlobServiceClient } from '@azure/storage-blob';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { createDatabase } from '../postgres/database.js';
import { createPostgresPlatform } from '../postgres/index.js';
import { createAzureBlobStore } from '../azure/blob.js';
import { createEngineDataHttp } from '../engine-store-http.js';
import { createAzureIntentDispatcher } from '../../../azure-api/intent-dispatch.js';
import { createIntentWorker } from '../../../agentcore/intent-worker.js';
import { verifyGatewayGrant } from '../../gateway-grant.js';
import { intentFixture } from './intent-fixture.js';

let platform, pool, container;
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

async function setup(copilotCommand) {
  const copilotEndpoint = 'https://broker.invalid/api/intent/copilot';
  const provider = copilotCommand
    ? { copilotEndpoint }
    : { modelEndpoint: 'https://model.invalid/v1' };
  const claims = [];
  if (copilotCommand) vi.stubEnv('RUNTIME_MCP_CREDENTIALS', 'gateway_only');
  const f = copilotCommand
    ? await copilotFixture(platform, pool)
    : await intentFixture(platform, [{}, {}], {
        agentCli: 'codex',
        cliModels: { codex: 'pinned' },
      });
  const engineEndpoint = 'https://engine.invalid/engine-data';
  const poolOrigin = 'https://intent.region.sessions.azurecontainerapps.io';
  const management = randomUUID();
  const runtimeVersion = randomUUID();
  const requests = [],
    grants = [],
    observations = [],
    errors = [];
  const thread = randomUUID();
  const engine = createEngineDataHttp({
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
    const response = await engine(new Request(url, options));
    const value = JSON.parse(response.body);
    if (value.error) errors.push(value.error.code);
    return new Response(response.body, response);
  };
  const execute = vi.fn(
    copilotCommand
      ? async (payload, deps) => {
          try {
            return await copilotStage(payload, deps, observations);
          } catch (error) {
            errors.push(error.message);
            throw error;
          }
        }
      : async (payload, { store, env }) => {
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
        },
  );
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
      const server = createIntentWorker({
        verificationKey: publicKey,
        engineEndpoint,
        ...provider,
        mcpEndpoint: 'https://mcp.invalid/api',
        runtimeVersion,
        execute,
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
    if (faults.start && path === '/intent/start') {
      await response.body.cancel();
      throw Error('lost start reply');
    }
    return response;
  };
  const blobs = {
    ...platform.blobs,
    put: async (...args) => {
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
    mcpEndpoint: 'https://mcp.invalid/api',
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

it('fails closed before a new start when the pinned Blob version is missing', async () => {
  const f = await setup();
  await f.start();
  expect(await f.tick()).toBe('pending');
  await vi.waitFor(async () => expect(await f.tick()).toBe('stopped'), { interval: 10 });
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
  expect(await f.tick()).toBe('stopped');
  expect(await f.step()).toEqual({ state: 'FAILED' });
  expect(f.requests.filter((r) => r.path === '/intent/start')).toHaveLength(1);
  expect(f.execute).toHaveBeenCalledOnce();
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

// Run the actual stage implementation and isolated CLI spawner. The fixture
// substitutes the provider executable and simulates the remote question tool.
async function copilotStage(payload, deps, observations) {
  const { runStage } = await import('../../../agentcore/commands/run-stage.js');
  const { materializeStage, renderRulesDoc } =
    await import('../../../agentcore/stage-materializer.js');
  const { workspaceDir, executionId, stageInstanceId, orchestratorRunId, stageCallbackId } =
    payload;
  const file = join(workspaceDir, 'response');
  const before = await readFile(file, 'utf8').catch(() => null);
  const result = await runStage(payload, {
    ...deps,
    materializeStage,
    renderRulesDoc,
    mcpEntry: '/unused',
    runStageCli: async (options) => {
      const outcome = await deps.runStageCli(options);
      const response = JSON.parse(await readFile(file, 'utf8'));
      observations.push({ workspaceDir, before, ...response });
      if (!payload.resumeFrom)
        await deps.store.createHumanTask({
          executionId,
          stageInstanceId,
          orchestratorRunId,
          ownership: { orchestratorRunId, stageCallbackId, stageInstanceId },
          kind: 'question',
          prompt: 'Which branch?',
        });
      return outcome;
    },
  });
  return result;
}

const cliFixture = String.raw`
const fs=require('node:fs'), path=require('node:path'), crypto=require('node:crypto');
const args=process.argv.slice(2);
const config=JSON.parse(fs.readFileSync(args.find(a=>a.startsWith('--additional-mcp-config=@')).split('@')[1]));
const relay=config.mcpServers.aidlc;
if(relay.env.COPILOT_GITHUB_TOKEN!==''||relay.tools.length!==3||!relay.tools.includes('ask_question')||JSON.stringify(config).includes(process.env.COPILOT_GITHUB_TOKEN)) process.exit(1);
const home=process.env.COPILOT_HOME;
const resume=args.find(a=>a.startsWith('--resume='))?.slice(9);
const sessionId=resume||crypto.randomUUID();
const dir=path.join(home,'session-state',sessionId),file=path.join(dir,'events.jsonl');
const prompt=fs.readFileSync(0,'utf8');
const append=(type,data)=>fs.appendFileSync(file,JSON.stringify({type,data})+'\n');
if (!resume){
  fs.mkdirSync(dir,{recursive:true});
  append('session.start',{sessionId, context:{cwd:process.cwd()}});
}else{
  const events=fs.readFileSync(file,'utf8').trim().split('\n').map(e=>JSON.parse(e));
  if(events[0].data.context.cwd!==process.cwd()||events[1].data.content!=='first')process.exit(2);
  append('session.resume',{sessionId});
}
append('user.message',{content:resume?'second':'first'});
fs.writeFileSync(path.join(home,'debug.log'),process.env.COPILOT_GITHUB_TOKEN);
const digest=crypto.createHash('sha256').update(process.env.COPILOT_GITHUB_TOKEN).digest('hex');
fs.writeFileSync('response',JSON.stringify({digest,sessionId,answered:prompt.includes('main'),model:args[args.indexOf('--model')+1]}));
console.log(JSON.stringify({type:resume?'session.resume':'session.start',data:{sessionId}}));
console.log(JSON.stringify({type:'session.usage_checkpoint',data:{accountingSnapshot:{modelMetrics:{'selected-model':{usage:{inputTokens:resume?35:20,outputTokens:4}}}}}}));
console.log(JSON.stringify({type:'result',sessionId,exitCode:0}));
`;

it('redeems only in the isolated Copilot process and resumes the parked session with rotated user material', async () => {
  const root = await mkdtemp(join(tmpdir(), 'intent-command-'));
  try {
    const command = join(root, 'copilot');
    await writeFile(command, '#!' + process.execPath + '\n' + cliFixture, { mode: 0o700 });
    const f = await setup(command);
    await f.start();
    const collect = async () => {
      expect(await f.tick()).toBe('pending');
      await vi.waitFor(async () => expect(await f.tick()).toBe('stopped'), {
        interval: 25,
        timeout: 5000,
      });
    };
    await collect();
    expect(f.errors).toEqual([]);
    expect(f.observations).toHaveLength(1);
    expect(await f.step()).toEqual({ state: 'WAITING' });
    await f.connect(1);
    await f.answer('main');
    await f.step();
    await f.step();
    await collect();
    expect(f.errors).toEqual([]);
    expect(await f.step()).toEqual({ state: 'SUCCEEDED' });
    const [first, next] = f.observations;
    expect(first.before).toBeNull();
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
});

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
    expect(f.claims).toHaveLength(1);
    expect(f.secrets.get).toHaveBeenCalledTimes(mode === 'lost reply' ? 1 : 0);
    expect(f.execute).not.toHaveBeenCalled();
    expect(servers.size).toBe(0);
  },
);
