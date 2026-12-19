import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createDatabase, migrateDatabase, transaction } from '../postgres/database.js';
import { createCopilotAuthorizationRepository } from '../postgres/copilot-authorizations.js';
import { admitQuorumEdit, withQuorumDrain } from '../postgres/quorum-drain.js';
import { createPostgresPlatform } from '../postgres/index.js';
import { humanArtifactScope } from './artifact-fixture.js';

const database = 'drain_' + randomUUID().replaceAll('-', '');
let admin, pool, platform;
beforeEach(async () => {
  const url = new URL(process.env.PLATFORM_TEST_DATABASE);
  admin = createDatabase({ provider: 'local', connectionString: url.href });
  await admin.query(`CREATE DATABASE "${database}"`);
  url.pathname = '/' + database;
  pool = createDatabase({ provider: 'local', connectionString: url.href });
  await migrateDatabase(pool);
  await pool.query(
    await readFile(new URL('../../../../infra/azure/quorum-drain.sql', import.meta.url), 'utf8'),
  );
  platform = await createPostgresPlatform({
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
  });
});
afterEach(async () => {
  await pool?.end();
  await admin?.query(`DROP DATABASE "${database}"`);
  await admin?.end();
});

it('excludes concurrent admission in either order, including a release that fails', async () => {
  const f = await humanArtifactScope(platform);
  const request = () =>
    platform.knowledge.requestQuorumEdit(f.scope, {
      actor: f.actor,
      artifactId: f.source.id,
      changeDescription: 'test',
    });
  await transaction(pool, async (db) => {
    await admitQuorumEdit(db);
    await expect(withQuorumDrain(pool, async () => {})).rejects.toThrow(/Concurrent/);
  });
  await expect(
    withQuorumDrain(pool, async () => {
      await expect(request()).rejects.toMatchObject({ code: 'QUORUM_DRAINING' });
      await expect(withQuorumDrain(pool, async () => {})).rejects.toThrow(/Concurrent/);
      throw new Error('aborted release');
    }),
  ).rejects.toThrow(/aborted release/);
  await expect(request()).resolves.toMatchObject({ state: 'PLANNING' });
  const [signal] = await platform.outbox.claim({ executionId: f.scope.intentId, quorumOnly: true });
  await withQuorumDrain(pool, async (counts) => {
    expect(await counts()).toEqual({ edits: 1, signals: 1, dispatches: 0 });
    await platform.controllerActivities.closeQuorumEdit({
      ...signal.payload,
      fromState: 'PLANNING',
    });
    expect(await counts()).toEqual({ edits: 0, signals: 1, dispatches: 0 });
    await platform.outbox.acknowledge(signal);
    expect(await counts()).toEqual({ edits: 0, signals: 0, dispatches: 0 });
  });
});

it('counts parked, overdue, unknown and legacy work and even expired dispatches, excluding imported history and other signals', async () => {
  await pool.query(`INSERT INTO executions(execution_id,project_id,status,started_at,data) VALUES
    ('real','project','DONE','past','{}'), ('archive','project','DONE','past','{"migration":{"historical":true}}');
    INSERT INTO process_records(execution_id,record_key,data) VALUES
    ('real','QEDIT#1','{"state":"AWAITING_APPROVAL"}'),
    ('real','QEDIT#2','{"state":"APPLYING","updatedAt":"2000-01-01"}'),
    ('real','QEDIT#3','{}'),
    ('real','QEDIT#4','{"state":"SUCCEEDED"}'),
    ('archive','QEDIT#5','{"state":"PLANNING"}');
    INSERT INTO workflow_outbox(id,execution_id,run_id,signal_name,payload) VALUES
    ('a','real','run','quorum-edit-decided','{}'), ('b','real','run','other','{}');
    INSERT INTO quorum_dispatches(execution_id,record_key,dispatch_key,request_hash,claim_hash,expires_at,started)
    VALUES ('real','QEDIT#4','k','h','h',now()-interval '1 day',true)`);
  await withQuorumDrain(pool, async (counts) => {
    expect(await counts()).toEqual({ edits: 3, signals: 1, dispatches: 1 });
  });
});

it('stops verification on a missing view or a lost lock connection without reconnecting', async () => {
  const db = await pool.connect();
  await withQuorumDrain({ connect: async () => db }, async (counts) => {
    expect(await counts()).toEqual({ edits: 0, signals: 0, dispatches: 0 });
    await db.end();
    await expect(counts()).rejects.toThrow();
  });
  await pool.query('DROP VIEW public.quorum_drain_status');
  await expect(withQuorumDrain(pool, (counts) => counts())).rejects.toMatchObject({
    code: '42P01',
  });
  await transaction(pool, admitQuorumEdit);
});

it('keeps managed edits closed across lock loss and fences stale, missing and concurrent releases', async () => {
  const sql = await readFile(
    new URL('../../../../infra/azure/quorum-activation.sql', import.meta.url),
    'utf8',
  );
  await pool.query(sql);
  await pool.query(`INSERT INTO executions(execution_id,project_id,status,started_at,data) VALUES
    ('live','project','DONE','past','{}'), ('archive','project','DONE','past','{"migration":{"historical":true}}')`);
  const sha = 'a'.repeat(64);
  const api = await createPostgresPlatform({
    pool,
    provider: 'local',
    binding: platform.binding,
    quorum: { route: 'b'.repeat(64), oauthClientId: 'consent', releaseSha256: sha },
  });
  const write = (pin, id = 'live') =>
    transaction(pool, async (db) => {
      await admitQuorumEdit(db, pin);
      await db.query(
        "INSERT INTO process_records(execution_id,record_key,data) VALUES ($1,'QEDIT#one','{}')",
        [id],
      );
    });
  const denied = { code: 'QUORUM_DRAINING' };
  const manage = (work) => withQuorumDrain(pool, work, { writable: true });
  await write(undefined, 'archive');
  await expect(write(sha)).rejects.toMatchObject(denied);
  await expect(api.verifyReadiness()).rejects.toMatchObject(denied);
  await expect(
    manage(async (_, inspect) => {
      expect(await inspect()).toBeNull();
      throw new Error('startup interrupted');
    }),
  ).rejects.toThrow('startup interrupted');
  await expect(write(sha)).rejects.toMatchObject(denied);
  await manage(async (_, inspect, setActive) => {
    await setActive(null, sha);
    expect(await inspect()).toBe(sha);
    await expect(write(sha)).rejects.toMatchObject(denied);
  });
  await pool.query(sql);
  expect((await api.verifyReadiness()).quorumReleaseSha256).toBe(sha);
  await expect(write('b'.repeat(64))).rejects.toMatchObject(denied);
  await expect(write(undefined)).rejects.toMatchObject({ code: 'AI503' });
  await write(sha);
  await expect(manage((_, inspect, setActive) => setActive(null, sha))).rejects.toThrow(
    /admission/,
  );
  await manage((_, inspect, setActive) => setActive(sha, null));
  await pool.query("UPDATE process_records SET data='{}' WHERE record_key='QEDIT#one'");
  await pool.query('ALTER TABLE process_records DISABLE TRIGGER quorum_admission_guard');
  await expect(manage((_, inspect, setActive) => setActive(null, sha))).rejects.toThrow(
    /admission/,
  );
});

it('commits a managed request and its outbox signal only after activation and lets it finish while closed', async () => {
  await pool.query(
    await readFile(
      new URL('../../../../infra/azure/quorum-activation.sql', import.meta.url),
      'utf8',
    ),
  );
  const releaseSha256 = 'c'.repeat(64);
  const quorum = { route: 'd'.repeat(64), oauthClientId: 'consent', releaseSha256 };
  const api = await createPostgresPlatform({
    provider: 'local',
    pool,
    binding: platform.binding,
    quorum,
  });
  const f = await humanArtifactScope(api, {
    agentCli: 'copilot',
    cliModels: { copilot: 'legacy' },
    tierModels: { quorum: { copilot: 'pinned' } },
  });
  await createCopilotAuthorizationRepository(pool).connect({
    userId: f.actor.userId,
    expectedRevision: 0,
    connection: {
      status: 'connected',
      oauthClientId: quorum.oauthClientId,
      githubUserId: 'gh-' + f.actor.userId,
      connectionId: randomUUID(),
      secretReference: { name: 'fixture', version: randomUUID() },
    },
  });
  const request = () =>
    api.knowledge.requestQuorumEdit(f.scope, {
      actor: f.actor,
      artifactId: f.source.logicalKey,
      changeDescription: 'Adjust timing',
    });
  const manage = (work) => withQuorumDrain(pool, work, { writable: true });
  await expect(request()).rejects.toMatchObject({ code: 'QUORUM_DRAINING' });
  await manage(async (counts, _, setActive) => {
    expect(await counts()).toEqual({ edits: 0, signals: 0, dispatches: 0 });
    await setActive(null, releaseSha256);
  });
  await expect(request()).resolves.toMatchObject({ state: 'PLANNING' });
  await manage(async (counts, _, setActive) => {
    expect(await counts()).toEqual({ edits: 1, signals: 1, dispatches: 0 });
    await setActive(releaseSha256, null);
  });
  const [signal] = await api.outbox.claim({ executionId: f.scope.intentId, quorumOnly: true });
  await api.controllerActivities.closeQuorumEdit({ ...signal.payload, fromState: 'PLANNING' });
  await api.outbox.acknowledge(signal);
  await manage(async (counts) =>
    expect(await counts()).toEqual({ edits: 0, signals: 0, dispatches: 0 }),
  );
});
