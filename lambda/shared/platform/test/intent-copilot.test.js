import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createIntentMcpClient } from '../../../agentcore/mcp/gateway-proxy.js';
import { issueToolContent } from '../intent-issue-input.js';
import { createHash, generateKeyPairSync, sign, randomBytes, randomUUID } from 'node:crypto';
import { beforeAll, afterAll, it, expect } from 'vitest';
import { createDatabase } from '../postgres/database.js';
import { createPostgresPlatform } from '../postgres/index.js';
import { issueGatewayGrant, gatewayPolicyDigest } from '../../gateway-grant.js';
import { createIntentCopilotApi } from '../../../azure-broker/intent-copilot.js';
import { createIntentGatewayHandlers } from '../../../azure-api/intent-gateway-host.js';
import { createIntentMcpHttp } from '../intent-mcp-http.js';
import { GRANT_HEADER, SESSION_HEADER, encodeGatewaySession } from '../../mcp/gateway-session.js';
import { copilotFixture } from './intent-copilot-fixture.js';

let pool, platform;
const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
beforeAll(async () => {
  pool = createDatabase({
    provider: 'local',
    connectionString: process.env.PLATFORM_TEST_DATABASE,
  });
  platform = await createPostgresPlatform({
    provider: 'local',
    pool,
    blobs: {},
    binding: {
      provider: 'local',
      adapterVersion: 1,
      schemaVersion: 1,
      workflowHost: 'local',
      runtimeProfile: 'local',
      workflowVersion: randomUUID(),
    },
  });
});
afterAll(async () => pool?.end());

async function sent() {
  const f = await copilotFixture(platform, pool);
  const profile = randomUUID();
  const { workers } = f.intent;
  f.dispatch.mockImplementation((input) => workers.accept(input, profile));
  await f.start();
  const job = await workers.claim(profile);
  const claim = randomBytes(32).toString('hex');
  await workers.prepare(job, {
    challenge: randomBytes(32).toString('hex'),
    claimHash: createHash('sha256').update(claim).digest('hex'),
  });
  const scope = {
    ...f.scope,
    executionId: f.executionId,
    stageId: job.stageId,
    stageCallbackId: job.callback,
    policyDigest: gatewayPolicyDigest(f.call().stage.policy),
  };
  const issue = async (overrides) =>
    issueGatewayGrant(
      { ...scope, ...overrides },
      {
        keyId: 'test',
        sign: (bytes) => sign('sha256', bytes, privateKey),
        ttlSeconds: 3600,
        now: () => Date.parse(job.issuedAt),
        randomId: () => job.grantId,
      },
    );
  const grant = await issue({});
  const api = createIntentCopilotApi({
    pool,
    binding: platform.binding,
    oauthClientId: f.oauthClientId,
    publicKeyFor: async (kid) => (kid === 'test' ? publicKey : null),
    secrets: f.secrets,
  });
  const request = (overrides = {}, headers = {}) =>
    api(
      new Request('https://broker.invalid/api/intent/copilot', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify({ grant, claim, ...overrides }),
      }),
    );
  return { ...f, job, request, grant, claim, issue };
}

it('redeems exactly once under concurrency and keeps authorization material out of the job', async () => {
  const f = await sent();
  const responses = await Promise.all([f.request(), f.request()]);
  expect(responses.map((r) => r.status).toSorted()).toEqual([200, 403]);
  const response = responses.find((r) => r.status === 200);
  expect(response.headers['Cache-Control']).toBe('no-store');
  const lease = JSON.parse(response.body);
  expect(lease.material.value).toBe([...f.tokens.values()][0]);
  expect(lease.expiresAt).toBeLessThanOrEqual(Date.now() + 300000);
  const queries = f.secrets.get.mock.calls.length;
  expect(await f.request()).toMatchObject({ status: 403, body: '{}' });
  expect(f.secrets.get).toHaveBeenCalledTimes(queries);
  const row = (await pool.query('SELECT data FROM process_records WHERE record_key=$1', [f.job.sk]))
    .rows[0].data;
  expect(row.redeemedAt).toBeTruthy();
  for (const value of [f.grant, f.claim, lease.material.value, 'secretReference', 'claimHash'])
    expect(JSON.stringify(row)).not.toContain(value);
});

it('denies cross-scope and browser requests before secret access', async () => {
  const f = await sent();
  for (const input of [
    { userId: f.userId },
    { grant: f.grant + 'x' },
    { claim: 'a'.repeat(64) },
    ...(await Promise.all(
      [
        'orchestratorRunId',
        'stageId',
        'projectId',
        'stageCallbackId',
        'policyDigest',
        'unitSlug',
      ].map(async (name) => ({ grant: await f.issue({ [name]: randomUUID() }) })),
    )),
  ])
    expect((await f.request(input)).status).toBe(403);
  expect((await f.request({}, { origin: 'https://app.invalid' })).status).toBe(403);
  expect(f.secrets.get).not.toHaveBeenCalled();
});

it.each(['cancel', 'revoke', 'rotate', 'retire', 'remove'])(
  'fences %s during vault access',
  async (change) => {
    const f = await sent();
    const original = [...f.tokens.values()][0];
    f.secrets.get.mockImplementationOnce(async () => {
      if (change === 'cancel') await f.intent.cancel(f.scope);
      if (change === 'revoke') await f.revoke();
      if (change === 'rotate') await f.connect(1);
      if (change === 'retire') await platform.grants.retireGrant({ grantId: f.job.grantId });
      if (change === 'remove') {
        await f.role(null);
        await f.role('member');
      }
      return original;
    });
    expect(await f.request()).toMatchObject({ status: 403, body: '{}' });
    expect(f.secrets.get).toHaveBeenCalledOnce();
    if (change === 'remove')
      expect((await platform.membership.get(f.scope.projectId, f.userId)).membershipRole).toBe(
        'member',
      );
    expect((await f.request()).status).toBe(change === 'rotate' ? 200 : 403);
  },
);
it('allows a rotated token only for the pinned GitHub account and generation', async () => {
  const f = await sent();
  const next = await f.connect(1);
  const response = await f.request();
  expect(JSON.parse(response.body).material.value).toBe(f.tokens.get(next.secretReference.version));
  const other = await sent();
  await other.connect(1, { githubUserId: randomUUID(), connectionId: randomUUID() });
  expect((await other.request()).status).toBe(403);
  expect(other.secrets.get).not.toHaveBeenCalled();
});
it('refuses an unpinned model, a different starter and a disconnected binding at schedule time', async () => {
  for (const meta of [
    { cliModels: { copilot: 'auto' } },
    { startedBy: randomUUID() },
    { credentialBinding: null },
  ]) {
    const f = await copilotFixture(platform, pool, [{}], meta);
    await expect(f.start()).rejects.toThrow();
    expect(f.dispatch).not.toHaveBeenCalled();
  }
});

it('isolates the hosted redemption route and refuses unsafe startup configuration', async () => {
  const { startIntentBroker } = await import('../../../azure-broker/intent-host.js');
  await expect(startIntentBroker({})).resolves.toBeUndefined();
  const id = randomUUID();
  await expect(
    startIntentBroker({
      AZURE_INTENT_BROKER_ENABLED: 'true',
      AZURE_CONTROL_CLIENT_ID: id,
      AZURE_INTENT_BROKER_CLIENT_ID: id,
      AZURE_BROKER_CLIENT_ID: randomUUID(),
    }),
  ).rejects.toThrow('private intent broker');
});
it('never retries ambiguous redemption or exposes the response error', async () => {
  const { createIntentCopilotClient } =
    await import('../../../agentcore/cli/intent-copilot-lease.js');
  for (const endpoint of [
    'http://broker.invalid/api/intent/copilot',
    'https://user@broker.invalid/api/intent/copilot',
    'https://broker.invalid/agent-auth/copilot',
    'https://broker.invalid/api/intent/copilot?target=other',
  ])
    expect(() => createIntentCopilotClient({ endpoint })).toThrow();
  const endpoint = 'https://broker.invalid/api/intent/copilot';
  const f = await sent();
  const signal = new AbortController().signal;
  const input = { grant: f.grant, claim: f.claim, signal, deadline: Date.parse(f.job.deadline) };
  const requests = [];
  const redeem = createIntentCopilotClient({
    endpoint,
    fetcher: async (url, options) => {
      requests.push({ url, options });
      const response = await f.request(JSON.parse(options.body));
      throw new Error(response.body);
    },
  });
  await expect(redeem(input)).rejects.toThrow(/^Copilot authorization unavailable$/);
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({
    url: endpoint,
    options: { credentials: 'omit', cache: 'no-store', redirect: 'error', method: 'POST' },
  });
  expect((await f.request()).status).toBe(403);
});

it('requires pinned workspace access and a consumed plan approval for each mutation', async () => {
  const f = await sent();
  const { executionId } = f;
  const { stageInstanceId } = f.worker();
  const { projectId, orchestratorRunId } = f.scope;
  const key = 'INTENT#' + orchestratorRunId;
  const repo = 'sample/app';
  const policy = { planApproval: 'required' };
  const grant = await f.issue({ policyDigest: gatewayPolicyDigest(policy) });
  const http = createIntentMcpHttp({
    ...platform,
    pool,
    oauthClientId: f.oauthClientId,
    publicKeyFor: async () => publicKey,
  });
  const call = async (tool, overrides = {}, args = {}) =>
    (
      await http(
        new Request('https://mcp.invalid/api', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            [GRANT_HEADER]: grant,
            [SESSION_HEADER]: encodeGatewaySession({
              validationRound: 0,
              role: 'author',
              stageInstanceId,
              model: 'selected-model',
              checkpointOwner: true,
              canAsk: true,
              policy,
              ...overrides,
            }),
          },
          body: JSON.stringify({ name: 'aidlc___' + tool, arguments: args }),
        }),
      )
    ).status;
  expect((await f.request()).status).toBe(200);
  await f.execution.updateStageState({
    ...f.worker(),
    state: 'RUNNING',
    cli: 'copilot',
    cliSessionId: randomUUID(),
  });
  // Model a released stage with a plan checkpoint and a pinned checkout.
  const run = (
    await pool.query('SELECT data FROM process_records WHERE execution_id=$1 AND record_key=$2', [
      executionId,
      key,
    ])
  ).rows[0].data;
  const save = () =>
    pool.query('UPDATE process_records SET data=$3 WHERE execution_id=$1 AND record_key=$2', [
      executionId,
      key,
      run,
    ]);
  await pool.query('UPDATE executions SET data=data || $2::jsonb WHERE execution_id=$1', [
    executionId,
    { repos: [repo] },
  ]);
  run.github = { seed: { ref: randomUUID() } };
  run.plan.github = [{ repo }];
  run.plan.stages[0].policy = policy;
  run.plan.stages[0].outputArtifacts = ['code-generation-plan'];
  await save();
  expect(await call('list_workspace')).toBe(403);
  run.plan.githubWorkspace = 1;
  await save();
  expect(await call('run_workspace_checks')).toBe(403);
  run.plan.github[0].checks = 'typescript-v1';
  await save();
  expect(await call('run_workspace_checks')).toBe(403);
  expect(await call('list_workspace')).toBe(200);
  for (const bad of [
    { role: 'reader' },
    { role: 'reviewer' },
    { checkpointOwner: false },
    { validationRound: 2 },
  ])
    expect(await call('read_workspace_file', bad)).toBe(403);
  expect(await call('read_workspace_file', {}, { path: 'private' })).toBe(403);
  expect(await call('write_workspace_file')).toBe(403);
  expect(await call('delete_workspace_file')).toBe(403);
  expect(
    await call('request_plan_approval', {}, { plan: 'Add file', testInstructions: 'Run tests' }),
  ).toBe(200);
  const answerPlan = async (option) => {
    const { pendingHumanTaskId: humanTaskId } = await f.read();
    expect(await call('list_workspace')).toBe(403);
    await f.execution.answerHumanTask({
      executionId,
      humanTaskId,
      status: 'answered',
      answer: { answers: [{ selectedOptions: [option] }] },
      answeredBy: f.userId,
    });
    expect(await call('write_workspace_file')).toBe(403);
    await f.activities.resumeHumanTask({
      executionId,
      intentId: executionId,
      projectId,
      orchestratorRunId,
      humanTaskId,
      stageInstanceId,
      stageCallbackId: f.job.callback,
    });
    await f.execution.resumeStageRow(f.worker());
    return humanTaskId;
  };
  const humanTaskId = await answerPlan(0);
  expect(await call('write_workspace_file')).toBe(200);
  expect(await call('delete_workspace_file')).toBe(200);
  expect(await call('run_workspace_checks')).toBe(200);
  expect(await call('run_workspace_checks', { role: 'reviewer' })).toBe(403);
  expect(await call('run_workspace_checks', {}, { command: 'other' })).toBe(403);
  expect(await f.execution.listReceipts(executionId)).toMatchObject([
    { kind: 'plan-approval', humanTaskId },
  ]);
  // A newer rejection withdraws permission even while the first receipt exists.
  expect(
    await call('request_plan_approval', {}, { plan: 'Replace file', testInstructions: 'Retest' }),
  ).toBe(200);
  await answerPlan(1);
  expect(await call('run_workspace_checks')).toBe(403);
  expect(await call('write_workspace_file')).toBe(403);
  expect(await call('read_workspace_file')).toBe(200);
  await f.role('viewer');
  expect(await call('read_workspace_file')).toBe(403);
});

it('requires a live redeemed turn, pinned scope and allowed role on every governed tool call', async () => {
  const f = await sent();
  let time = Date.now();
  const tools = createIntentMcpHttp({
    ...platform,
    pool,
    oauthClientId: f.oauthClientId,
    publicKeyFor: async () => publicKey,
    now: () => time,
  });
  const call = async ({
    scope = {},
    name = 'aidlc___send_output',
    args = { content: 'governed' },
    headers = {},
  } = {}) =>
    tools(
      new Request('https://mcp.invalid/api', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [GRANT_HEADER]: f.grant,
          [SESSION_HEADER]: encodeGatewaySession({
            role: 'author',
            stageInstanceId: f.worker().stageInstanceId,
            model: 'selected-model',
            policy: f.call().stage.policy,
            ...scope,
          }),
          ...headers,
        },
        body: JSON.stringify({ name, arguments: args }),
      }),
    );
  await f.execution.updateStageState({
    ...f.worker(),
    state: 'RUNNING',
    cli: 'copilot',
    cliSessionId: randomUUID(),
  });
  expect((await call()).status).toBe(403);
  const reply = await f.request();
  expect(reply.status).toBe(200);
  const lease = JSON.parse(reply.body);
  for (const change of [
    { scope: { role: 'reader' } },
    { scope: { stageInstanceId: randomUUID() } },
    { scope: { stageAttempt: 1 } },
    { scope: { model: 'substituted' } },
    { scope: { policy: { unexpected: true } } },
    { scope: { stageCallbackId: randomUUID() } },
    { name: 'other___send_output' },
    { name: 'aidlc___update_artifact' },
    { name: 'aidlc___write_workspace_file', scope: { checkpointOwner: true }, args: {} },
    { name: 'aidlc___read_attachment', args: { attachmentId: randomUUID() } },
    { name: 'aidlc___read_attachment', args: { attachmentId: randomUUID(), path: '/other' } },
    { name: 'other___read_attachment', args: { attachmentId: randomUUID() } },
    {
      name: 'aidlc___read_attachment',
      scope: { role: 'reader' },
      args: { attachmentId: randomUUID() },
    },
    { name: 'aidlc___ask_question', args: { questions: [] }, scope: { canAsk: false } },
    { args: { content: lease.material.value } },
    { args: { content: 'untrusted', ownership: f.worker().ownership } },
    { headers: { origin: 'https://browser.invalid' } },
  ])
    expect((await call(change)).status).toBe(403);
  expect(await f.execution.getOutputs(f.executionId)).toHaveLength(0);
  expect((await call()).status).toBe(200);
  time = lease.expiresAt;
  expect((await call()).status).toBe(403);
  time = Date.now();
  await platform.grants.retireGrant({ grantId: f.job.grantId });
  expect((await call()).status).toBe(403);
  expect(await f.execution.getOutputs(f.executionId)).toHaveLength(1);
});

it('limits bootstrap reads to the current job and checks lease and membership for engine access', async () => {
  const f = await sent();
  const { engine } = createIntentGatewayHandlers({
    platform,
    pool,
    oauthClientId: f.oauthClientId,
    publicKeyFor: async (id) => (id === 'test' ? publicKey : null),
  });
  const read = async (op, grant = f.grant) => {
    const response = await engine(
      new Request('https://gateway.invalid/api/intent/engine', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ op, grant, args: [f.executionId] }),
      }),
    );
    return JSON.parse(response.body);
  };
  expect(await read('store.getExecution')).toMatchObject({
    ok: true,
    result: { executionId: f.executionId },
  });
  const denied = { error: { code: 'grant_invalid' } };
  expect(await read('store.getExecutionRecords')).toMatchObject(denied);
  expect(
    await read('store.getExecution', await f.issue({ stageCallbackId: randomUUID() })),
  ).toMatchObject(denied);
  expect(await read('store.getExecution', await f.issue({ unitSlug: 'lane' }))).toMatchObject(
    denied,
  );
  expect((await f.request()).status).toBe(200);
  expect(await read('store.getExecutionRecords')).toMatchObject({ ok: true });
  await pool.query('UPDATE process_records SET data=data || $2::jsonb WHERE record_key=$1', [
    f.job.sk,
    { leaseUntil: 1 },
  ]);
  expect(await read('store.getExecution')).toMatchObject(denied);
  await pool.query('UPDATE process_records SET data=data || $2::jsonb WHERE record_key=$1', [
    f.job.sk,
    { leaseUntil: Date.now() + 30000 },
  ]);
  expect(await read('store.getExecution')).toMatchObject({ ok: true });
  await f.role('viewer');
  expect(await read('store.getExecution')).toMatchObject(denied);
});

it('serves only pinned file chunks to the active job and fences revocation during a read', async () => {
  const f = await sent();
  const attachmentId = randomUUID();
  const bytes = Buffer.alloc(1024 * 1024 + 3, 0x61);
  const pin = {
    attachmentId,
    ref: 'private',
    size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
  await pool.query(
    "UPDATE process_records SET data=jsonb_set(data,'{plan,issueFiles}',$2::jsonb) WHERE execution_id=$1 AND record_key=$3",
    [f.executionId, JSON.stringify([pin]), 'INTENT#' + f.scope.orchestratorRunId],
  );
  let reads = 0,
    revoke = false,
    corrupt = false;
  const { engine } = createIntentGatewayHandlers({
    platform: {
      ...platform,
      blobs: {
        async get(scope, ref) {
          expect(scope.executionId).toBe(f.executionId);
          expect(ref).toBe(pin.ref);
          reads++;
          if (revoke) await f.role('viewer');
          return corrupt ? Buffer.alloc(bytes.length) : bytes;
        },
      },
    },
    pool,
    oauthClientId: f.oauthClientId,
    publicKeyFor: async () => publicKey,
  });
  const request = (input = {}, grant = f.grant) =>
    engine(
      new Request('https://gateway.invalid/api/intent/engine', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          grant,
          op: 'blob.readAttachmentChunk',
          args: [{ attachmentId, offset: 0, ...input }],
        }),
      }),
    );
  expect((await request()).status).toBe(403);
  expect((await f.request()).status).toBe(200);
  for (const input of [{ attachmentId: randomUUID() }, { offset: -1 }, { ref: 'foreign' }])
    expect((await request(input)).status).toBe(403);
  expect((await request({}, await f.issue({ stageCallbackId: randomUUID() }))).status).toBe(403);
  expect(reads).toBe(0);
  const response = await request({ offset: 1024 * 1024 });
  expect(JSON.parse(response.body)).toMatchObject({
    ok: true,
    result: {
      attachmentId,
      offset: 1024 * 1024,
      nextOffset: null,
      versionId: pin.sha256,
      bytesBase64: 'YWFh',
    },
  });
  expect(response.body).not.toContain(pin.ref);
  corrupt = true;
  expect((await request()).status).toBe(403);
  corrupt = false;
  revoke = true;
  expect((await request()).status).toBe(403);
  expect((await request()).status).toBe(403);
  expect(reads).toBe(3);
});

it.for(['issueFiles', 'answerFiles'])(
  'rechecks the live job for converted %s, including cached pages',
  async (source, { onTestFinished }) => {
    const f = await sent();
    const attachmentId = randomUUID();
    const bytes = Buffer.from('%PDF-1.7 fixture');
    const document = {
      attachmentId,
      mimeType: 'application/pdf',
      size: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    };
    const pin = { ...document, filename: 'report.pdf', ref: 'private-object' };
    const creation = source === 'issueFiles';
    await pool.query(
      'UPDATE process_records SET data=jsonb_set(data,$1,$2::jsonb) WHERE execution_id=$3 AND record_key=$4',
      [
        creation ? ['plan', 'issueFiles'] : ['answerFiles'],
        JSON.stringify([pin]),
        f.executionId,
        creation ? 'INTENT#' + f.scope.orchestratorRunId : f.job.sk,
      ],
    );
    await f.execution.updateStageState({
      ...f.worker(),
      state: 'RUNNING',
      cli: 'copilot',
      cliSessionId: randomUUID(),
    });
    const { mcp } = createIntentGatewayHandlers({
      platform: { ...platform, blobs: { get: async () => bytes } },
      pool,
      oauthClientId: f.oauthClientId,
      publicKeyFor: async () => publicKey,
    });
    const referenceDir = await mkdtemp(join(tmpdir(), 'intent-doc-'));
    onTestFinished(() => rm(referenceDir, { recursive: true, force: true }));
    await writeFile(join(referenceDir, attachmentId + '-report.pdf'), bytes);
    const replies = [];
    const options = {
      endpoint: 'https://gateway.invalid/api/intent/mcp',
      headers: {
        [GRANT_HEADER]: f.grant,
        [SESSION_HEADER]: encodeGatewaySession({
          role: 'author',
          stageInstanceId: f.worker().stageInstanceId,
          model: 'selected-model',
          policy: f.call().stage.policy,
        }),
      },
      async fetcher(url, init) {
        const response = await mcp(new Request(url, init));
        replies.push(JSON.parse(response.body));
        return new Response(response.body, response);
      },
    };
    let conversions = 0;
    const client = createIntentMcpClient({
      ...options,
      referenceDir,
      async extract(kind, input) {
        conversions++;
        expect(kind).toBe('pdf');
        expect(input).toEqual(bytes);
        if (!creation) await f.role('viewer');
        return Buffer.from('a'.repeat(7999) + '🌍end');
      },
    });
    const input = { name: 'aidlc___read_attachment', arguments: { attachmentId } };
    const unavailable = 'Intent tool unavailable';
    await expect(client.callTool(input)).rejects.toThrow(unavailable);
    expect((await f.request()).status).toBe(200);
    await expect(
      client.callTool({ ...input, arguments: { attachmentId, path: '/other' } }),
    ).rejects.toThrow(unavailable);
    const legacy = await createIntentMcpClient(options).callTool(input);
    expect(legacy.content[0].text).toContain('workspace only');
    expect(conversions).toBe(0);
    if (creation) {
      const first = await client.callTool(input);
      expect(replies.slice(-2)).toEqual([{ document }, { document }]);
      expect(JSON.parse(first.content[0].text)).toEqual({
        untrustedText: 'a'.repeat(7999),
        nextOffset: 7999,
      });
      const page = (offset) => client.callTool({ ...input, arguments: { attachmentId, offset } });
      expect(JSON.parse((await page(7999)).content[0].text)).toEqual({
        untrustedText: '🌍end',
        nextOffset: null,
      });
      for (const offset of [8000, 8004]) await expect(page(offset)).rejects.toThrow(unavailable);
      await f.role('viewer');
    }
    await expect(client.callTool(input)).rejects.toThrow(unavailable);
    expect(conversions).toBe(1);
  },
);

it('pages untrusted text, sends bounded raster images and never renders markup or Office files', () => {
  const content = (mimeType, bytes, offset) =>
    issueToolContent({ pin: { mimeType }, bytes }, offset)[0];
  const source = 'a'.repeat(7999) + '🌍<script>text</script>';
  const svg = Buffer.from(source);
  const first = JSON.parse(content('image/svg+xml', svg).text);
  expect(first.nextOffset).toBe(7999);
  const second = JSON.parse(content('image/svg+xml', svg, first.nextOffset).text);
  expect(first.untrustedText + second.untrustedText).toBe(source);
  expect(second.nextOffset).toBeNull();
  expect(content('image/png', Buffer.from('png'))).toEqual({
    type: 'image',
    mimeType: 'image/png',
    data: 'cG5n',
  });
  for (const mime of [
    'application/pdf',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'image/png',
  ]) {
    expect(content(mime, Buffer.alloc(1024 * 1024 + 1))).toMatchObject({
      type: 'text',
      text: expect.stringContaining('workspace only'),
    });
  }
});
