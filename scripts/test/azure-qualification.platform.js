import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { writeFileSync } from 'node:fs';
import { WebSocket } from 'ws';
import { it, expect, onTestFinished } from 'vitest';
import {
  access,
  audience,
  platform,
  pool,
  sharedDraft,
  start,
  tenantId,
  user,
} from '../../lambda/shared/platform/test/collaboration-fixture.js';
import { createAzureRealtimePublisher } from '../../lambda/shared/platform/azure/realtime.js';
import { publishApplicationEvents } from '../../lambda/shared/platform/application-events.js';
import { qualifyAzure } from '../azure-qualification.mjs';
import { deploymentEvidence, qualification } from './helpers/azure-dashboard.mjs';

// Use the real API, membership resolver, outbox and document service. Only
// the managed PubSub service and public HTTPS ingress are simulated here.
async function deployment() {
  const { owner, member, viewer, scope } = await sharedDraft();
  const outsider = await user('Outsider');
  const server = await start(undefined, true);
  const events = new EventEmitter();
  const state = { sockets: 0, group: null, closed: false, messages: 0 };
  const eventUrl =
    'wss://aidlctest-events.webpubsub.azure.com/client/hubs/aidlc?access_token=' + randomUUID();
  const realtime = createAzureRealtimePublisher({
    hub: 'aidlc',
    audience: platform.membership.realtimeAudience,
    client: {
      async getClientAccessToken({ userId, roles, groups }) {
        expect(userId).toBe(viewer.userId);
        expect(roles).toEqual([]);
        state.group = groups[0];
        return { url: state.url ?? eventUrl };
      },
      group: (group) => ({
        async sendToAll(payload) {
          if (group !== state.group || state.drop) return;
          if (payload.action === 'discussion.message') {
            state.messages++;
            if (state.wrongScope) payload.sprintId = randomUUID();
          }
          events.emit('message', Buffer.from(JSON.stringify(payload)), false);
        },
      }),
    },
  });
  const fixture = qualification(
    { after: onTestFinished },
    {
      tenant: tenantId,
      audience,
      scope: 'access_as_user',
      application: { ...platform, collaboration: access, realtime },
    },
  );
  const { env, approve, args, requests } = fixture;
  Object.assign(fixture.scope, scope, {
    ownerUserId: owner.userId,
    viewerUserId: viewer.userId,
    outsiderUserId: outsider.userId,
  });
  approve();
  writeFileSync(env.AZURE_SMOKE_ACCESS_TOKEN_FILE, owner.jwt);
  writeFileSync(env.AZURE_QUALIFICATION_VIEWER_TOKEN_FILE, viewer.jwt);
  writeFileSync(env.AZURE_QUALIFICATION_OUTSIDER_TOKEN_FILE, outsider.jwt);
  function connect(url, settings) {
    state.sockets++;
    expect(settings.followRedirects).toBe(false);
    expect(settings.origin).toBe(fixture.receipt.binding.frontend.VITE_APP_ORIGIN);
    if (url === eventUrl) {
      events.readyState = WebSocket.OPEN;
      events.terminate = () => {
        state.closed = true;
      };
      return events;
    }
    const target = new URL(url);
    expect(target.origin).toBe(fixture.receipt.binding.frontend.VITE_YJS_SERVER_URL);
    expect(target.pathname).toBe('/yjs/intent-draft-' + scope.intentId);
    return new WebSocket(
      'ws://127.0.0.1:' + server.server.address().port + target.pathname + target.search,
      settings,
    );
  }
  async function fetcher(url, options) {
    const response = await fixture.fetcher(url, options);
    if (options.method === 'POST' && (url.endsWith('/messages') || url.endsWith('/redact'))) {
      await publishApplicationEvents({
        outbox: platform.applicationEvents,
        realtime,
        projectId: scope.projectId,
      });
      if (state.lost && response.status === 201) throw new Error(owner.jwt);
      if (state.redaction && url.endsWith('/redact')) throw new Error(owner.jwt);
      if (state.drift) fixture.state.quorum = '0'.repeat(64);
    }
    return response;
  }
  const run = () => qualifyAzure([...args, '--live'], { env, fetcher, connect, timeout: 1500 });
  async function stored() {
    const result = await pool.query(
      "SELECT data FROM discussion_messages WHERE data->>'sprintId'=$1",
      [scope.intentId],
    );
    return result.rows.map(({ data }) => data);
  }
  return { state, fixture, scope, owner, member, run, requests, eventUrl, stored };
}

it('qualifies three Entra identities and both transports with no execution or sensitive receipt data', async () => {
  const { run, requests, owner, state, scope, stored, eventUrl, fixture } = await deployment();
  deploymentEvidence(fixture, { isolation: true });
  const receipt = await run();
  expect(receipt).toMatchObject({
    stage: 'deployment',
    isolationReceipts: 2,
    evidenceSha256: fixture.env.AZURE_DEPLOYMENT_EVIDENCE_SHA256,
    seedSha256: fixture.env.AZURE_BOOTSTRAP_APPROVED_SHA256,
    verified: true,
    cloudQualified: false,
    assetsVerified: 3,
  });
  expect(receipt.checks).toContain('viewer redaction readback');
  for (const value of [
    scope.projectId,
    scope.intentId,
    owner.jwt,
    owner.userId,
    eventUrl,
    'Disposable deployment',
  ])
    expect(JSON.stringify(receipt)).not.toContain(value);
  expect(state).toMatchObject({ closed: true, messages: 1 });
  expect(await stored()).toEqual([
    expect.objectContaining({ redacted: true, authorId: owner.userId }),
  ]);
  expect(requests.some((url) => url.endsWith('/start'))).toBe(false);
});

it('stops before connecting on identity swaps, an enrolled outsider or an off-target service URL', async () => {
  const { run, fixture, state, member, stored, eventUrl } = await deployment();
  const { scope, approve, env } = fixture;
  const outsider = scope.outsiderUserId;
  scope.outsiderUserId = member.userId;
  approve();
  await expect(run()).rejects.toThrow(/Entra user mappings/);
  const original = env.AZURE_QUALIFICATION_OUTSIDER_TOKEN_FILE;
  env.AZURE_QUALIFICATION_OUTSIDER_TOKEN_FILE = fixture.file + '.member';
  writeFileSync(env.AZURE_QUALIFICATION_OUTSIDER_TOKEN_FILE, member.jwt, { mode: 0o600 });
  await expect(run()).rejects.toThrow(/nonmember isolation/);
  env.AZURE_QUALIFICATION_OUTSIDER_TOKEN_FILE = original;
  scope.outsiderUserId = outsider;
  approve();
  state.url = eventUrl.replace('aidlctest-', 'another-');
  await expect(run()).rejects.toThrow(/scoped realtime grants/);
  expect(state.sockets).toBe(0);
  expect(await stored()).toEqual([]);
});

it.each([
  ['lost', 'discussion write and retry'],
  ['wrongScope', 'Web PubSub delivery and viewer readback'],
  ['drop', 'Web PubSub delivery and viewer readback'],
  ['redaction', 'discussion cleanup'],
  ['drift', 'unchanged draft and active releases'],
])('redacts a committed probe and fails safely on %s', async (fault, stage) => {
  const { run, state, stored } = await deployment();
  state[fault] = true;
  await expect(run()).rejects.toMatchObject({ message: 'Azure qualification failed at ' + stage });
  expect(state.closed).toBe(true);
  expect(await stored()).toEqual([expect.objectContaining({ redacted: true })]);
});
