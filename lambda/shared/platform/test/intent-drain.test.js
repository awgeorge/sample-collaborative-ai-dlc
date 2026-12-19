import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createDatabase, migrateDatabase, transaction } from '../postgres/database.js';
import { withIntentDrain } from '../postgres/intent-drain.js';
import { createPostgresPlatform } from '../postgres/index.js';
import { intentFixture } from './intent-fixture.js';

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
    await readFile(new URL('../../../../infra/azure/intent-drain.sql', import.meta.url), 'utf8'),
  );
  platform = await createPostgresPlatform({
    provider: 'local',
    pool,
    blobs: {},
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

const hash = 'a'.repeat(64);
it('locks admission in either order, preserves cursor updates and keeps starts closed across maintenance failures', async () => {
  const f = await intentFixture(platform);
  const start = () => f.intent.schedule(f.scope);
  await expect(start()).rejects.toMatchObject({ code: 'INTENT_DRAINING' });
  await withIntentDrain(pool, async (inspect, setActive) => {
    expect(await inspect()).toMatchObject({
      active: null,
      initialized: false,
      runs: 0,
      signals: 0,
      jobs: 0,
    });
    await setActive(null, hash);
    await expect(start()).rejects.toMatchObject({ code: 'INTENT_DRAINING' });
    await expect(withIntentDrain(pool, async () => {})).rejects.toThrow(/Concurrent/);
  });
  await start();
  await transaction(pool, async (db) => {
    await db.query(
      "INSERT INTO process_records(execution_id,record_key,data) VALUES($1,'INTENT#other','{}')",
      [f.executionId],
    );
    await expect(withIntentDrain(pool, async () => {})).rejects.toThrow(/Concurrent/);
  });
  await expect(
    withIntentDrain(pool, async (inspect, setActive) => {
      expect(await inspect()).toMatchObject({ active: hash, initialized: true, signals: 1 });
      await setActive(hash, null);
      throw new Error('simulated crash');
    }),
  ).rejects.toThrow(/simulated/);
  await f.start();
  const other = await intentFixture(platform);
  await expect(other.intent.schedule(other.scope)).rejects.toMatchObject({
    code: 'INTENT_DRAINING',
  });
  await withIntentDrain(pool, async (inspect, setActive) => {
    expect(await inspect()).toMatchObject({ active: null, initialized: true });
    await expect(setActive(hash, null)).rejects.toThrow(/changed/);
  });
});

it('includes parked runs, unknown and stopping jobs and undelivered answers, excluding unrelated and historical work', async () => {
  await withIntentDrain(pool, (_, setActive) => setActive(null, hash));
  await pool.query(`INSERT INTO executions(execution_id,project_id,status,started_at,data) VALUES
    ('real','p','WAITING_FOR_HUMAN','past','{"status":"WAITING_FOR_HUMAN"}'),
    ('archive','p','RUNNING','past','{"migration":{"historical":true}}');
    INSERT INTO process_records(execution_id,record_key,data) VALUES
    ('real','INTENT#run','{}'),('real','INTENT_JOB#1','{"state":"done"}'),
    ('real','INTENT_JOB#2','{"state":"stopping"}'),('real','INTENT_JOB#3','{}'),
    ('archive','INTENT#past','{}'),('archive','INTENT_JOB#old','{}');
    INSERT INTO workflow_outbox(id,execution_id,run_id,signal_name,payload) VALUES
    ('a','real','run','human-task-answered','{}'),('b','real','run','quorum-edit-requested','{}'),
    ('c','archive','past','intent-start','{}'),('d','real','old','intent-cancelled','{}')`);
  await withIntentDrain(pool, async (inspect) => {
    expect(await inspect()).toMatchObject({ runs: 1, jobs: 2, signals: 2 });
    await pool.query(`UPDATE executions SET status='SUCCEEDED',data='{"status":"SUCCEEDED"}' WHERE execution_id='real';
      UPDATE workflow_outbox SET delivered_at=now();
      UPDATE process_records SET data='{"state":"done"}' WHERE record_key LIKE 'INTENT_JOB#%'`);
    expect(await inspect()).toMatchObject({ runs: 0, jobs: 0, signals: 0 });
    await pool.query(`INSERT INTO process_records(execution_id,record_key,data) VALUES
      ('real','DELIVERY#waiting','{"hostedGitHub":true,"lease":null,"availableAt":"2100-01-01"}'),
      ('real','DELIVERY#active','{"hostedGitHub":true,"lease":"id","availableAt":"2100-01-01"}'),
      ('real','DELIVERY#expired','{"hostedGitHub":true,"lease":"id","availableAt":"2000-01-01"}')`);
    expect(await inspect()).toMatchObject({ jobs: 1 });
    await pool.query('ALTER TABLE process_records DISABLE TRIGGER intent_admission_guard');
    await expect(inspect()).rejects.toThrow(/admission/);
  });
});

it('cannot schedule from an older transaction snapshot after a drain closes admission', async () => {
  const f = await intentFixture(platform);
  await withIntentDrain(pool, (_, setActive) => setActive(null, hash));
  let attempts = 0;
  await expect(
    transaction(pool, async (db) => {
      await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      await db.query('SELECT 1 FROM intent_admission');
      if (++attempts === 1) await withIntentDrain(pool, (_, setActive) => setActive(hash, null));
      await db.query(
        "INSERT INTO process_records(execution_id,record_key,data) VALUES($1,'INTENT#late','{}')",
        [f.executionId],
      );
    }),
  ).rejects.toMatchObject({ code: 'AI503' });
  expect(attempts).toBe(2);
});
