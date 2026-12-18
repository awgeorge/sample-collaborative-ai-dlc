import { localCollector } from './telemetry-fixture.js';
import { unobserved } from '../telemetry.js';
import { randomUUID } from 'node:crypto';
import { generateKeyPair, SignJWT } from 'jose';
import { createAzureQuorumRunner } from '../../../azure-broker/quorum-runner.js';
import { localQuorumWorker } from './quorum-worker-fixture.js';
import { createQuorumModelApi } from '../../../azure-broker/quorum.js';
import { createAzureQuorumDispatcher } from '../azure/quorum-dispatch.js';
import { createQuorumSignalHandler } from '../quorum-workflow.js';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { quorumDispatchKey } from '../quorum-signals.js';
import { createDatabase } from '../postgres/database.js';
import { createPostgresPlatform } from '../postgres/index.js';
import { createCopilotAuthorizationRepository } from '../postgres/copilot-authorizations.js';
import { humanArtifactScope } from './artifact-fixture.js';

let pool, accounts;
beforeAll(() => {
  pool = createDatabase({
    provider: 'local',
    connectionString: process.env.PLATFORM_TEST_DATABASE,
  });
  accounts = createCopilotAuthorizationRepository(pool);
});
afterAll(async () => pool?.end());

const profile = { oauthClientId: 'user-consent', route: 'original' };
const model = {
  agentCli: 'copilot',
  cliModels: { copilot: 'legacy' },
  tierModels: { quorum: { copilot: 'pinned' } },
};
async function scene(selection = model) {
  let now = Date.now();
  const binding = {
    provider: 'local',
    adapterVersion: 1,
    schemaVersion: 1,
    workflowHost: 'test-host',
    workflowVersion: randomUUID(),
    runtimeProfile: 'simulated',
  };
  const open = (quorum = profile) =>
    createPostgresPlatform({
      provider: 'local',
      pool,
      binding,
      quorum,
      clock: () => new Date(now).toISOString(),
    });
  const platform = await open();
  const f = await humanArtifactScope(platform, selection);
  const connect = async (actor = f.actor, overrides = {}) =>
    accounts.connect({
      userId: actor.userId,
      expectedRevision: (await accounts.get(actor.userId))?.revision ?? 0,
      connection: {
        status: 'connected',
        oauthClientId: profile.oauthClientId,
        githubUserId: 'gh-' + actor.userId,
        connectionId: randomUUID(),
        secretReference: { name: 'fixture', version: randomUUID() },
        ...overrides,
      },
    });
  const request = () =>
    platform.knowledge.requestQuorumEdit(f.scope, {
      actor: f.actor,
      artifactId: f.source.logicalKey,
      changeDescription: 'Adjust timing',
    });
  const claim = (host = platform) =>
    host.outbox.claim({ executionId: f.scope.intentId, quorumOnly: true });
  const decide = (actor, editId, decision = 'approve') =>
    platform.knowledge.decideQuorumEdit(f.scope, { actor, editId, decision });
  return {
    ...f,
    platform,
    open,
    connect,
    request,
    claim,
    decide,
    actions: platform.controllerActivities,
    now: () => now,
    advance: (ms) => {
      now += ms;
    },
  };
}

it.each([
  {},
  { ...model, agentCli: 'other' },
  { agentCli: 'copilot', cliModels: { copilot: 'auto' } },
  { agentCli: 'copilot', cliModels: { copilot: 'AuTo' } },
])(
  'requires an explicit captured Copilot model before recording a request %j',
  async (selection) => {
    const f = await scene(selection);
    await f.connect();
    await expect(f.request()).rejects.toMatchObject({ code: 'QUORUM_MODEL_REQUIRED' });
    expect(await f.claim()).toEqual([]);
  },
);

it('rejects missing, expired and foreign consent without creating a blocking edit', async () => {
  const f = await scene();
  await expect(f.request()).rejects.toMatchObject({ code: 'COPILOT_RECONNECT_REQUIRED' });
  for (const invalid of [{ expiresAt: 1 }, { oauthClientId: 'other-app' }]) {
    await f.connect(f.actor, invalid);
    await expect(f.request()).rejects.toMatchObject({ code: 'COPILOT_RECONNECT_REQUIRED' });
  }
  expect(await f.platform.execution.listQuorumEdits(f.scope.intentId)).toEqual([]);
  expect(await f.claim()).toEqual([]);
});

it('allows same-account rotation but fences reconnection during plan generation', async () => {
  const f = await scene();
  const original = await f.connect();
  const edit = await f.request();
  expect(JSON.stringify(edit)).not.toMatch(/dispatch|secretReference|githubUserId/);
  const [{ payload }] = await f.claim();
  await f.connect();
  expect(await f.actions.readQuorumWork({ ...payload, phase: 'PLANNING' })).toMatchObject({
    requestedCli: model.agentCli,
    cliModels: model.cliModels,
    tierModels: model.tierModels,
  });
  await accounts.revoke({ userId: f.actor.userId, expectedRevision: original.revision + 1 });
  await f.connect();
  await expect(
    f.actions.recordQuorumPlan({ ...payload, plan: { items: [] } }),
  ).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
  expect((await f.actions.readQuorumEdit(payload)).state).toBe('PLANNING');
});

it('checks the approver independently and still permits a rejection without model consent', async () => {
  const f = await scene();
  await f.connect();
  await f.request();
  const [{ payload }] = await f.claim();
  await f.actions.recordQuorumPlan({ ...payload, plan: { items: [] } });
  await f.platform.membership.change({
    spaceId: f.scope.projectId,
    userId: f.viewer.userId,
    actorId: f.actor.userId,
    role: 'member',
    action: 'role-changed',
    before: await f.platform.membership.get(f.scope.projectId, f.viewer.userId),
  });
  await expect(f.decide(f.viewer, payload.editId)).rejects.toMatchObject({
    code: 'COPILOT_RECONNECT_REQUIRED',
  });
  expect(await f.claim()).toEqual([]);
  expect(await f.decide(f.viewer, payload.editId, 'reject')).toMatchObject({ state: 'REJECTED' });
});

it('isolates queued work, activities and recovery by the captured route', async () => {
  const f = await scene();
  const other = await f.open({ ...profile, route: 'new-hub' });
  await f.connect();
  await f.request();
  expect(await f.claim(other)).toEqual([]);
  expect(await other.outbox.claim({ executionId: f.scope.intentId })).toEqual([]);
  const [{ payload }] = await f.claim();
  await expect(other.controllerActivities.readQuorumEdit(payload)).rejects.toMatchObject({
    code: 'CONDITION_FAILED',
  });
  f.advance(3600_000);
  expect(await other.controllerActivities.expireDueQuorumEdits()).toEqual({
    checked: 0,
    expired: 0,
  });
  expect(await f.actions.expireDueQuorumEdits()).toEqual({ checked: 1, expired: 1 });
});

async function pending() {
  const f = await scene();
  await f.connect();
  await f.request();
  const [{ payload: scope }] = await f.claim();
  const input = {
    scope,
    phase: 'PLANNING',
    artifactId: f.source.logicalKey,
    attempt: 1,
    prompt: 'Private document',
    model: 'pinned',
  };
  const request = { ...input, idempotencyKey: quorumDispatchKey(input) };
  const receipts = async () =>
    (await pool.query('SELECT * FROM quorum_dispatches WHERE execution_id=$1', [scope.intentId]))
      .rows;
  return { ...f, request, receipts, scope };
}

it('serializes reservations and starts across hosts, then reuses the result until publication', async () => {
  const f = await pending();
  const other = (await f.open()).controllerActivities;
  const claims = await Promise.allSettled(
    [f.actions, other].map((a) => a.reserveQuorumDispatch(f.request, 10000)),
  );
  expect(claims.filter((c) => c.status === 'fulfilled')).toHaveLength(1);
  const { grant } = claims.find((c) => c.status === 'fulfilled').value;
  const receipt = JSON.stringify(await f.receipts());
  for (const field of [grant.prompt, grant.claimId, 'secretReference'])
    expect(receipt).not.toContain(field);
  const auth = await other.authorizeQuorumInvocation(grant);
  expect(auth.binding).toMatchObject({ userId: f.actor.userId, provider: 'copilot' });
  expect(auth.binding).not.toHaveProperty('secretReference');
  const starts = await Promise.allSettled(
    [other, f.actions].map((a) => a.startQuorumInvocation(grant)),
  );
  expect(starts.filter((s) => s.status === 'fulfilled')).toHaveLength(1);
  const result = { ok: true, text: '{"items":[]}' };
  await other.finishQuorumInvocation(grant, { ...result, debug: 'private' });
  await expect(other.finishQuorumInvocation(grant, { ok: false })).rejects.toThrow();
  expect(await f.actions.readQuorumResult(f.request)).toEqual(result);
  expect(
    await (await f.open()).controllerActivities.reserveQuorumDispatch(f.request, 5000),
  ).toEqual({ result });
  await expect(
    other.reserveQuorumDispatch({ ...f.request, prompt: 'different' }, 5000),
  ).rejects.toThrow();
  await f.actions.recordQuorumPlan({ ...f.scope, plan: JSON.parse(result.text) });
  expect(await f.receipts()).toEqual([]);
  await expect(other.readQuorumResult(f.request)).rejects.toThrow();
});

it('reclaims only unused grants and never repeats an ambiguous model attempt', async () => {
  const f = await pending();
  const reserve = () => f.actions.reserveQuorumDispatch(f.request, 1000);
  const { grant: old } = await reserve();
  f.advance(1000);
  const { grant } = await reserve();
  expect(grant.claimId).not.toBe(old.claimId);
  await expect(f.actions.authorizeQuorumInvocation(old)).rejects.toThrow();
  await f.actions.startQuorumInvocation(grant);
  f.advance(1000);
  await expect(
    f.actions.finishQuorumInvocation(grant, { ok: true, text: 'late' }),
  ).rejects.toThrow();
  expect(await reserve()).toEqual({ result: { ok: false } });
  f.advance(3600_000);
  await f.actions.checkQuorumDeadline(f.scope);
  expect(await f.receipts()).toEqual([]);
});

it('binds the grant to its prompt, model, phase, attempt, document and current account', async () => {
  const f = await pending();
  const { grant } = await f.actions.reserveQuorumDispatch(f.request, 10000);
  for (const override of [
    { prompt: 'other' },
    { model: 'other' },
    { phase: 'APPLYING' },
    { attempt: 2 },
    { artifactId: f.consumer.logicalKey },
    { idempotencyKey: randomUUID() },
    { claimId: randomUUID() },
    { userId: f.viewer.userId },
  ])
    await expect(f.actions.authorizeQuorumInvocation({ ...grant, ...override })).rejects.toThrow();
  await f.connect(f.actor, { githubUserId: 'changed' });
  await expect(f.actions.startQuorumInvocation(grant)).rejects.toThrow();
  expect((await f.receipts())[0].started).toBe(false);
});

async function service(f, telemetry = unobserved) {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const tenantId = randomUUID();
  const clientId = randomUUID();
  const audience = randomUUID();
  const origin = 'https://model.example.invalid';
  const sign = (claims = {}) =>
    new SignJWT({
      tid: tenantId,
      ver: '2.0',
      azp: clientId,
      idtyp: 'app',
      roles: ['Quorum.Invoke'],
      aud: audience,
      ...claims,
    })
      .setProtectedHeader({ alg: 'RS256' })
      .setIssuer('https://login.microsoftonline.com/' + tenantId + '/v2.0')
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(privateKey);
  const token = await sign();
  const credential = { getToken: vi.fn(async () => ({ token })) };
  const invokeIsolated = vi.fn().mockResolvedValue({ ok: true, text: '{"items":[]}' });
  const secrets = { get: vi.fn(async () => 'gho_fixtureOnly') };
  const handle = telemetry.http(
    'quorum.model',
    createQuorumModelApi({
      identity: { tenantId, audience, clientId, keySet: publicKey },
      activities: (await f.open()).controllerActivities,
      copilot: {
        repository: accounts,
        secrets,
      },
      invokeIsolated,
      now: f.now,
    }),
  );
  const send = (body, access = token, signal) =>
    handle(
      new Request(origin + '/api/quorum/invoke', {
        method: 'POST',
        signal,
        headers: { Authorization: 'Bearer ' + access, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
    );
  const deliver = async (url, options) => {
    const res = await handle(new Request(url, options));
    return new Response(null, { status: res.status });
  };
  const dispatch = (fetcher = deliver) =>
    createAzureQuorumDispatcher({
      activities: f.actions,
      configuration: { origin, audience },
      credential,
      fetcher,
    });
  return { sign, send, deliver, dispatch, invokeIsolated, secrets, credential, audience };
}

const shot = ({ model: selected, ...request }) => ({
  ...request,
  requestedCli: 'copilot',
  cliModels: { copilot: selected },
  timeoutMs: 30000,
});

it('denies delegated scopes, wrong service identities, stale grants and replays before model access', async () => {
  const f = await pending();
  const s = await service(f);
  const { grant } = await f.actions.reserveQuorumDispatch(f.request, 30000);
  for (const claims of [
    { azp: randomUUID() },
    { tid: randomUUID() },
    { aud: randomUUID() },
    { roles: ['platform-admin'] },
    { idtyp: 'user' },
    { scp: 'user_impersonation' },
  ])
    expect((await s.send(grant, await s.sign(claims))).status).toBe(403);
  expect((await s.send(grant, 'invalid')).status).toBe(403);
  expect((await s.send({ ...grant, prompt: 'forged' })).status).toBe(409);
  expect(s.secrets.get).not.toHaveBeenCalled();
  expect(s.invokeIsolated).not.toHaveBeenCalled();
  expect(await s.send(grant)).toEqual({ status: 204, headers: { 'Cache-Control': 'no-store' } });
  expect((await s.send(grant)).status).toBe(409);
  expect(s.invokeIsolated).toHaveBeenCalledOnce();
  expect(s.secrets.get).toHaveBeenCalledOnce();
});

it('reconciles a lost response using only the committed receipt, including on another invocation', async () => {
  const f = await pending();
  const s = await service(f);
  const fetcher = vi.fn(async (url, options) => {
    await s.deliver(url, options);
    throw new Error('lost response');
  });
  const expected = { ok: true, text: '{"items":[]}' };
  expect(await s.dispatch(fetcher)(shot(f.request))).toEqual(expected);
  expect(await s.dispatch(fetcher)(shot(f.request))).toEqual(expected);
  expect(s.invokeIsolated).toHaveBeenCalledOnce();
  expect(s.credential.getToken).toHaveBeenCalledWith(
    'api://' + s.audience + '/.default',
    expect.any(Object),
  );
  expect(fetcher).toHaveBeenCalledOnce();
  const [, options] = fetcher.mock.calls[0];
  expect(options.redirect).toBe('error');
  expect(options.body).not.toMatch(/gho_fixture|secretReference|oauthClientId|userId/);
  const [call] = s.invokeIsolated.mock.calls[0];
  expect(call.lease.material.value).toBe('gho_fixtureOnly');
  expect(call).toMatchObject({ prompt: f.request.prompt, model: 'pinned', timeoutMs: 30000 });
  expect(call).not.toHaveProperty('scope');
  expect(call).not.toHaveProperty('claimId');
});

it('ignores forged HTTP output and rechecks account ownership after secret redemption', async () => {
  const f = await pending();
  const s = await service(f);
  const fake = () => Response.json({ ok: true, text: 'forged' });
  await expect(s.dispatch(fake)(shot(f.request))).rejects.toMatchObject({
    code: 'CONDITION_FAILED',
  });
  f.advance(30001);
  s.secrets.get.mockImplementationOnce(async () => {
    await accounts.revoke({ userId: f.actor.userId, expectedRevision: 1 });
    return 'gho_fixtureOnly';
  });
  await expect(s.dispatch()(shot(f.request))).rejects.toThrow();
  expect(s.invokeIsolated).not.toHaveBeenCalled();
});

it('uses the requester and then the distinct approving reviewer for a complete edit', async () => {
  const f = await scene();
  const requester = await f.connect();
  const reviewer = await f.connect(f.viewer);
  await f.platform.membership.change({
    spaceId: f.scope.projectId,
    userId: f.viewer.userId,
    actorId: f.actor.userId,
    role: 'member',
    action: 'role-changed',
    before: await f.platform.membership.get(f.scope.projectId, f.viewer.userId),
  });
  const s = await service(f);
  s.invokeIsolated
    .mockResolvedValueOnce({ ok: true, text: '{"items":[]}' })
    .mockResolvedValueOnce({ ok: true, text: '# Approved' });
  const handle = createQuorumSignalHandler({ activities: f.actions, oneShot: s.dispatch() });
  const edit = await f.request();
  await handle((await f.claim())[0]);
  await f.decide(f.viewer, edit.editId);
  await handle((await f.claim())[0]);
  expect(s.secrets.get.mock.calls).toEqual([
    [requester.secretReference],
    [reviewer.secretReference],
  ]);
  expect(s.invokeIsolated.mock.calls.map(([call]) => call.model)).toEqual(['pinned', 'pinned']);
  expect(
    (await f.platform.knowledge.getArtifactContent(f.scope, { artifactId: f.source.logicalKey }))
      .content,
  ).toBe('# Approved');
});

it('drops raw provider diagnostics and refuses reflected lease material', async () => {
  const f = await pending();
  const s = await service(f);
  s.invokeIsolated.mockResolvedValueOnce({
    ok: true,
    text: 'reflected gho_fixtureOnly',
    trace: 'private',
  });
  expect(await s.dispatch()(shot(f.request))).toEqual({ ok: false });
  expect(JSON.stringify(await f.receipts())).not.toMatch(/private|gho_fixtureOnly/);
});

it('rejects a response that arrives after the credential expires even within the phase window', async () => {
  const f = await pending();
  await f.connect(f.actor, { expiresAt: f.now() + 5000 });
  const s = await service(f);
  s.invokeIsolated.mockImplementationOnce(async () => {
    f.advance(5000);
    return { ok: true, text: 'stale' };
  });
  const { grant } = await f.actions.reserveQuorumDispatch(f.request, 30000);
  expect((await s.send(grant)).status).toBe(409);
  expect(s.invokeIsolated.mock.calls[0][0].timeoutMs).toBe(5000);
  expect((await f.receipts())[0].result).toBeNull();
});

it('runs a signed worker turn through the private host and replays only the stored receipt', async () => {
  const f = await pending();
  const s = await service(f);
  const worker = await localQuorumWorker();
  const paths = [];
  try {
    s.invokeIsolated.mockImplementation(
      createAzureQuorumRunner({
        poolOrigin: 'https://quorum.fixture.region.azurecontainerapps.io',
        credential: { getToken: async () => ({ token: 'pool-fixture' }) },
        sign: worker.sign,
        fetcher: async (url, options) => {
          const { pathname, search } = new URL(url);
          paths.push(pathname);
          if (pathname === '/.management/stopSession') return new Response(null);
          const headers = new Headers(options.headers);
          headers.delete('authorization');
          return fetch(worker.url + pathname + search, { ...options, headers });
        },
      }),
    );
    const expected = { ok: true, text: '{"items":[]}' };
    expect(await s.dispatch()(shot(f.request))).toEqual(expected);
    expect(await s.dispatch()(shot(f.request))).toEqual(expected);
    expect(paths).toEqual(['/quorum/challenge', '/quorum/run', '/.management/stopSession']);
    expect(s.invokeIsolated).toHaveBeenCalledOnce();
    expect(await worker.files()).toEqual(['fake.cjs']);
    expect(JSON.stringify(await f.receipts())).not.toMatch(
      /gho_fixture|pool-fixture|Private document/,
    );
  } finally {
    await worker.close();
  }
});

it('avoids claiming cancelled work and forwards later cancellation to the isolated runner', async ({
  onTestFinished,
}) => {
  const f = await pending();
  const collector = await localCollector(onTestFinished);
  const s = await service(f, collector.host('aidlc-quorum'));
  const { grant } = await f.actions.reserveQuorumDispatch(f.request, 30000);
  expect((await s.send(grant, undefined, AbortSignal.abort())).status).toBe(409);
  expect(s.secrets.get).not.toHaveBeenCalled();
  expect((await f.receipts())[0].started).toBe(false);
  const controller = new AbortController();
  let cancelled;
  s.invokeIsolated.mockImplementationOnce(async ({ signal }) => {
    controller.abort();
    cancelled = signal.aborted;
    return { ok: false };
  });
  expect((await s.send(grant, undefined, controller.signal)).status).toBe(204);
  expect(cancelled).toBe(true);
  await collector.shutdown();
  expect(collector.operations('quorum.model')).toEqual({ rejected: 1, error: 1 });
  expect(await s.dispatch()(shot(f.request))).toEqual({ ok: false });
  expect(s.invokeIsolated).toHaveBeenCalledOnce();
});
