import { afterEach, expect, it, vi } from 'vitest';
import { generateKeyPairSync, sign, randomUUID } from 'node:crypto';
import { mkdtemp, rm, readdir, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { currentCredentialSession } from '../../../agentcore/credential-session.js';
import { createIntentWorker } from '../../../agentcore/intent-worker.js';
import { intentSessionProof } from '../intent-session.js';
import { issueGatewayGrant } from '../../gateway-grant.js';

const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const signer = (bytes) => sign('sha256', bytes, privateKey);
const engineEndpoint = 'https://engine.invalid/engine-data';
const runtimeVersion = 'release1';
const roots = [],
  servers = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  for (const root of roots.splice(0)) await rm(root, { force: true, recursive: true });
});

async function fixture(mode) {
  const root = await mkdtemp(join(tmpdir(), 'intent-worker-'));
  roots.push(root);
  const dispatchId = 'a'.repeat(64);
  const payload = {
    projectId: randomUUID(),
    executionId: randomUUID(),
    stageId: 'plan',
    stageInstanceId: 'plan0',
    stageCallbackId: randomUUID(),
    orchestratorRunId: randomUUID(),
    requestedCli: 'codex',
  };
  payload.intentId = payload.executionId;
  const grant = await issueGatewayGrant(payload, { sign: signer, keyId: 'worker-test' });
  const secret = randomUUID();
  const dispose = vi.fn();
  const prepareRuntime = vi.fn(async () => ({
    token: secret,
    expiresAt: Date.now() + (mode === 'expired' ? -1 : 30000),
    dispose,
  }));
  const row = { ...payload, state: 'PENDING' };
  const invocation = {};
  const execute = vi.fn(async ({ workspaceDir }, { env, getDriver }) => {
    const session = currentCredentialSession();
    invocation.authorized = session.credentialEnvironment.AIDLC_GATEWAY_TOKEN === secret;
    invocation.session = session;
    invocation.args = getDriver('codex').buildInvocation({ prompt: 'local', model: 'pinned' }).args;
    invocation.tokenInParams = JSON.stringify({ env, args: invocation.args }).includes(secret);
    row.state = 'SUCCEEDED';
    row.cli = 'codex';
    row.cliSessionId = randomUUID();
    await writeFile(join(workspaceDir, 'file'), mode === 'leak' ? secret : 'work');
    await mkdir(join(workspaceDir, '.aidlc'));
    await writeFile(join(workspaceDir, '.aidlc', 'mcp-config.json'), grant);
    const sessions = join(env.V2_CODEX_STORE_DIR, 'sessions');
    await mkdir(sessions);
    if (mode === 'unrelated thread')
      await writeFile(join(sessions, 'another.jsonl'), 'other session');
    await writeFile(
      join(sessions, 'rollout-' + row.cliSessionId + '.jsonl'),
      JSON.stringify({
        type: 'session_meta',
        payload: { id: mode === 'corrupt' ? randomUUID() : row.cliSessionId },
      }) + '\n',
    );
    return { ok: true, state: row.state, stageInstanceId: row.stageInstanceId };
  });
  const server = createIntentWorker({
    verificationKey: publicKey,
    engineEndpoint,
    modelEndpoint: 'https://model.invalid/v1',
    mcpEndpoint: 'https://mcp.invalid/api',
    runtimeVersion,
    prepareRuntime,
    execute,
    root,
    fetcher: async (url, init) => {
      const data = JSON.parse(init.body);
      if (data.op === 'store.getExecution' && data.grant === grant)
        return Response.json({
          ok: true,
          result: {
            status: 'RUNNING',
            orchestratorRunId: payload.orchestratorRunId,
            agentCli: 'codex',
          },
        });
      if (url !== engineEndpoint || data.grant !== grant || data.op !== 'store.getStage')
        return new Response(null, { status: 403 });
      return Response.json({ ok: true, result: row });
    },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  const post = (op, body, headers) =>
    fetch('http://127.0.0.1:' + server.address().port + '/intent/' + op, {
      method: 'POST',
      body,
      headers,
    });
  const challenge = await (await post('challenge')).json();
  const start = {
    payload,
    grant,
    dispatchId,
    runtimeVersion,
    engineEndpoint,
    modelEndpoint: 'https://model.invalid/v1',
    mcpEndpoint: 'https://mcp.invalid/api',
    deadline: Date.now() + 60_000,
  };
  function send(op, input, proof = op, nonce = challenge.challenge) {
    const body = JSON.stringify(input);
    return post(op, body, {
      'content-type': 'application/json',
      'x-intent-signature': signer(intentSessionProof(proof, nonce, body)).toString('base64url'),
    });
  }
  const result = async () => {
    let response;
    await vi.waitFor(
      async () => {
        response = await (await send('result', { dispatchId })).json();
        expect(response.state).not.toEqual('RUNNING');
      },
      { interval: 10 },
    );
    return response;
  };
  return { invocation, root, execute, post, send, start, prepareRuntime, dispose, result };
}

it('requires a stage-bound signature, consumes a racing start once and permits only signed result reads', async () => {
  const f = await fixture();
  const { start, send } = f;
  expect((await send('start', start, 'result')).status).toBe(403);
  expect((await send('start', start, 'start', 'b'.repeat(64))).status).toBe(403);
  expect(
    (await send('start', { ...start, payload: { ...start.payload, stageCallbackId: 'wrong' } }))
      .status,
  ).toBe(403);
  expect((await send('start', { ...start, modelEndpoint: 'https://other.invalid/' })).status).toBe(
    403,
  );
  expect(f.prepareRuntime).not.toHaveBeenCalled();
  const replies = await Promise.all([send('start', start), send('start', start)]);
  expect(replies.map((r) => r.status).toSorted()).toEqual([200, 409]);
  expect((await f.post('result')).status).toBe(403);
  const result = await f.result();
  expect(result).toMatchObject({ state: 'COMPLETE', result: { state: 'SUCCEEDED' } });
  expect(result.checkpoint.entries.map((e) => e[0])).toContain('workspace/file');
  expect(result.checkpoint.entries.map((e) => e[0])).not.toContain('workspace/.aidlc');
  expect(await f.result()).toEqual(result);
  expect(f.execute).toHaveBeenCalledOnce();
  expect(f.invocation.authorized).toBe(true);
  expect(f.invocation.session.disposed).toBe(true);
  expect(f.invocation.tokenInParams).toBe(false);
  expect(f.invocation.args.join(' ')).toContain(start.modelEndpoint);
  expect(f.invocation.args.join(' ')).not.toContain('amazon-bedrock');
  expect(f.dispose).toHaveBeenCalledOnce();
  expect(await readdir(f.root)).toEqual([]);
});
it.each(['leak', 'corrupt', 'expired', 'unrelated thread'])(
  'discards unsafe %s evidence before returning any data',
  async (mode) => {
    const f = await fixture(mode);
    expect((await f.send('start', f.start)).status).toBe(200);
    expect(await f.result()).toEqual({ state: 'FAILED', dispatchId: f.start.dispatchId });
    expect(await readdir(f.root)).toEqual([]);
    expect(f.dispose).toHaveBeenCalledOnce();
    if (mode === 'expired') expect(f.execute).not.toHaveBeenCalled();
  },
);
it('retires a session that sees forwarded management credentials', async () => {
  const f = await fixture();
  expect(
    (await f.post('challenge', undefined, { Authorization: 'Bearer ' + randomUUID() })).status,
  ).toBe(403);
  expect((await f.send('start', f.start)).status).toBe(403);
  expect(f.execute).not.toHaveBeenCalled();
});

it('consumes a signed check in a fresh session with no author, claim, workspace or output channel', async () => {
  const f = await fixture();
  const request = {
    profile: 'typescript-v1',
    dispatchId: f.start.dispatchId,
    runtimeVersion,
    deadline: Date.now() + 30000,
    sources: [
      ['src/math.ts', 'export const value: number = 4;'],
      [
        'test/math.test.ts',
        'import {value} from "../src/math.js";export function testValue(){return value === 4;}',
      ],
    ],
  };
  expect((await f.send('check', request, 'start')).status).toBe(403);
  expect((await f.send('check', { ...request, deadline: 0 })).status).toBe(403);
  expect((await f.send('check', { ...request, dispatchId: [request.dispatchId] })).status).toBe(
    403,
  );
  expect((await f.send('check', { ...request, runtimeVersion: 'old' })).status).toBe(403);
  expect((await f.send('check', { ...request, grant: f.start.grant })).status).toBe(400);
  const responses = await Promise.all([f.send('check', request), f.send('check', request)]);
  expect(responses.map((r) => r.status).toSorted()).toEqual([200, 409]);
  expect(await responses.find((r) => r.ok).json()).toEqual({
    dispatchId: request.dispatchId,
    runtimeVersion,
    result: { status: 'passed', tests: 1, buildSha256: expect.stringMatching(/^[a-f0-9]{64}$/) },
  });
  expect((await f.send('start', f.start)).status).toBe(409);
  expect((await f.send('result', { dispatchId: request.dispatchId })).status).toBe(409);
  expect(f.prepareRuntime).not.toHaveBeenCalled();
  expect(f.execute).not.toHaveBeenCalled();
});
