import { transaction } from '../postgres/database.js';
import { timeOnCommit } from '../telemetry.js';
import { createAzureIntentDispatcher } from '../../../azure-api/intent-dispatch.js';
import { createIntentDelivery } from '../postgres/intent-delivery.js';
import { deliverWorkflowSignals } from '../workflow-signals.js';
import { expect, it, vi } from 'vitest';
import { createTelemetry } from '../azure/telemetry.js';
import { observe, recordUsage, resumeTrace, traceFields, unobserved } from '../telemetry.js';
import { localCollector } from './telemetry-fixture.js';

it('leaves hosts inert by default and rejects unsafe collectors before startup', () => {
  expect(createTelemetry('api', {})).toBe(unobserved);
  expect(createTelemetry('api', { AIDLC_OTEL_ENABLED: 'true', OTEL_SDK_DISABLED: 'true' })).toBe(
    unobserved,
  );
  const env = {
    AIDLC_OTEL_ENABLED: 'true',
    AIDLC_OTEL_ENVIRONMENT: 'test',
    OTEL_EXPORTER_OTLP_ENDPOINT: 'https://collector.invalid',
  };
  for (const settings of [
    { OTEL_TRACES_SAMPLER_ARG: '1.1' },
    { AIDLC_OTEL_ENVIRONMENT: 'external input' },
    ...[
      '',
      'http://external.invalid',
      'https://user:private@collector.invalid',
      'https://collector.invalid/?token=private',
      'file:///test',
    ].map((OTEL_EXPORTER_OTLP_ENDPOINT) => ({ OTEL_EXPORTER_OTLP_ENDPOINT })),
  ])
    expect(() => createTelemetry('api', { ...env, ...settings })).toThrow(
      /^Configure an HTTPS OTLP/,
    );
  expect(traceFields()).toEqual({});
});

it('exports correlated bounded telemetry without request, response, exception or model content', async ({
  onTestFinished,
}) => {
  const c = await localCollector(onTestFinished);
  const api = c.host('api');
  const controller = c.host('controller');
  const request = {
    url: 'https://private.invalid/?secret=private',
    headers: new Headers({
      Authorization: 'private',
      traceparent: '00-' + '1'.repeat(32) + '-' + '2'.repeat(16) + '-01',
    }),
    body: 'private',
  };
  let origin;
  const handle = api.http('api.start', async () => {
    origin = traceFields();
    return { status: 201, headers: { 'cache-control': 'no-store' }, body: 'private' };
  });
  const result = await handle(request);
  expect(result.body).toBe('private');
  expect(result.headers['cache-control']).toBe('no-store');
  const id = result.headers['X-AIDLC-Trace-Id'];
  expect(id).not.toBe('1'.repeat(32));
  const failure = new Error('private');
  const work = vi.fn(async () => {
    resumeTrace(origin);
    recordUsage([
      { metrics: { tokensInput: 8, tokensOutput: 4, private: 12 }, resolvedModel: 'private' },
    ]);
    await observe('intent.dispatch', async () => {
      throw failure;
    });
  });
  await expect(controller.run('intent.step', work)).rejects.toBe(failure);
  expect(work).toHaveBeenCalledOnce();
  await api.http('api.request', async () => ({ status: 403, body: 'private' }))(request);
  await api.run('private', async () => {});
  await c.shutdown();
  expect(new Set(c.batches.map((b) => b.path))).toEqual(
    new Set(['/v1/logs', '/v1/traces', '/v1/metrics']),
  );
  expect(JSON.stringify(c.batches)).not.toContain('private');
  const get = (name) => c.spans().find((s) => s.name === name);
  expect(get('api.start').traceId).toBe(id);
  expect(get('intent.step')).toMatchObject({
    traceId: id,
    parentSpanId: get('api.start').spanId,
    status: { code: 2 },
  });
  expect(get('intent.dispatch')).toMatchObject({
    traceId: id,
    parentSpanId: get('intent.step').spanId,
  });
  expect(c.logs().find((l) => l.body.stringValue === 'intent.step')).toMatchObject({
    traceId: id,
    severityText: 'ERROR',
  });
  expect(c.metrics().map((m) => m.name)).toEqual(
    expect.arrayContaining(['aidlc_operations', 'aidlc_operation_duration', 'aidlc_model_usage']),
  );
  expect(JSON.stringify(c.metrics())).toContain('denied');
  expect(JSON.stringify(c.metrics())).not.toContain(id);
});

it('keeps overlapping invocations separate and ignores malformed persisted parents', async ({
  onTestFinished,
}) => {
  const c = await localCollector(onTestFinished);
  const host = c.host('gateway');
  const ids = await Promise.all(
    [1, 2, 3].map((i) =>
      host.run('worker.engine', async () => {
        const p = '00-' + String(i).repeat(32) + '-' + 'a'.repeat(16) + '-01';
        resumeTrace({ traceparent: i === 3 ? p + '-malformed' : p });
        await new Promise((resolve) => setTimeout(resolve, 1));
        return traceFields().traceparent.split('-')[1];
      }),
    ),
  );
  expect(ids[0]).toBe('1'.repeat(32));
  expect(ids[1]).toBe('2'.repeat(32));
  expect(ids[2]).not.toBe('3'.repeat(32));
  expect(new Set(ids).size).toBe(3);
  expect(traceFields()).toEqual({});
});

it('keeps counters and failure logs with root sampling at zero', async ({ onTestFinished }) => {
  const c = await localCollector(onTestFinished, '0');
  const host = c.host('controller');
  await host.run('intent.worker', async () => {
    expect(traceFields().traceparent.endsWith('-00')).toBe(true);
    return 'retry';
  });
  await c.shutdown();
  expect(c.spans()).toHaveLength(0);
  expect(c.logs()).toHaveLength(1);
  expect(c.metrics().some((m) => m.name === 'aidlc_operations')).toBe(true);
});

it('limits collaboration metrics to server totals and bounded events', async ({
  onTestFinished,
}) => {
  const c = await localCollector(onTestFinished);
  const yjs = c.host('aidlc-yjs');
  const values = {
    Connections: 2,
    Documents: 1,
    CapacityUtilization: 30,
    Updates: 3,
    PersistenceErrors: 0,
    RejectedConnections: 1,
    private: 123,
  };
  yjs.collaboration(values);
  yjs.collaboration({ ...values, Connections: 4, Updates: 2 });
  await c.shutdown();
  const metric = (name) => c.metrics().find((m) => m.name === name);
  expect(metric('aidlc_yjs_connections').gauge.dataPoints[0].asDouble).toBe(4);
  expect(metric('aidlc_yjs_events').sum.dataPoints.map((p) => p.asDouble)).toEqual([5, 0, 2]);
  expect(JSON.stringify(c.batches)).not.toContain('private');
});

it('preserves application results when the collector refuses all signals', async ({
  onTestFinished,
}) => {
  const c = await localCollector(onTestFinished, '1', 403);
  const api = c.host('aidlc-api');
  const value = { status: 403, body: 'private' };
  expect(await api.http('api.request', async () => value)({})).toBe(value);
  expect(await api.http('worker.engine', async () => ({ status: 200 }))({})).toEqual({
    status: 200,
  });
  await c.shutdown();
  expect(new Set(c.batches.map((b) => b.path)).size).toBe(3);
});

it('distinguishes empty polls from failures before the timer can obtain a ticket', async ({
  onTestFinished,
}) => {
  const c = await localCollector(onTestFinished);
  const telemetry = c.host('aidlc-intent-controller');
  const unavailable = new Error('private database failure');
  const fail = async () => {
    throw unavailable;
  };
  const claim = vi.fn().mockResolvedValueOnce(null).mockImplementation(fail);
  const worker = createAzureIntentDispatcher({
    platform: {
      binding: {},
      controllerActivities: { intentWorkflow: { workers: { claim } } },
      grants: { retireGrant: fail, isRetired: fail },
      blobs: { get: fail, put: fail, describe: fail },
    },
    taskHub: { name: 'IntentHub', account: 'intenttest' },
    credential: { getToken: fail },
    sign: fail,
    engineEndpoint: 'https://engine.invalid/api/intent/engine',
    modelEndpoint: 'https://model.invalid/v1',
    mcpEndpoint: 'https://mcp.invalid/api',
    poolOrigin: 'https://intent.region.sessions.azurecontainerapps.io',
    keyId: 'https://test.vault.azure.net/keys/intent/' + '1'.repeat(32),
    runtimeVersion: 'fixture',
    telemetry,
  });
  const delivery = createIntentDelivery({ pool: { connect: fail } });
  const signal = (take) =>
    deliverWorkflowSignals({ outbox: { claim: take }, workflow: { signal: fail }, telemetry });
  await expect(signal(async () => [])).resolves.toEqual({ delivered: 0 });
  await expect(signal(fail)).rejects.toBe(unavailable);
  expect(await worker.reconcile()).toBe('idle');
  await expect(worker.reconcile()).rejects.toBe(unavailable);
  await expect(delivery.reconcile('route', {}, telemetry)).rejects.toBe(unavailable);
  await c.shutdown();
  for (const name of ['workflow.claim', 'intent.claim'])
    expect(c.operations(name)).toEqual({ idle: 1, error: 1 });
  expect(c.operations('github.claim')).toEqual({ error: 1 });
  expect(c.spans()).toHaveLength(3);
  expect(c.logs()).toHaveLength(3);
  expect(JSON.stringify(c.batches)).not.toContain('private database failure');
});

it('keeps only committed timings across serialization retries, rollback and connection reuse', async ({
  onTestFinished,
}) => {
  const c = await localCollector(onTestFinished, '0');
  const host = c.host('aidlc-intent-controller');
  let retry = true;
  const db = {
    release: vi.fn(),
    query: async (sql) => {
      if (sql === 'COMMIT' && retry) {
        retry = false;
        throw Object.assign(new Error('serialization failure'), { code: '40001' });
      }
    },
  };
  const pool = { connect: async () => db };
  await host.run('intent.step', async () => {
    await transaction(pool, async (client) => {
      timeOnCommit(
        client,
        'intent',
        'SUCCEEDED',
        new Date(0).toISOString(),
        new Date(retry ? 1000 : 60000).toISOString(),
      );
    });
    await expect(
      transaction(pool, async (client) => {
        timeOnCommit(
          client,
          'gate',
          'question',
          new Date(0).toISOString(),
          new Date(60000).toISOString(),
        );
        throw Error('rollback');
      }),
    ).rejects.toThrow('rollback');
    await transaction(pool, async (client) => {
      timeOnCommit(client, 'intent', 'FAILED', undefined, new Date().toISOString());
      timeOnCommit(
        client,
        'gate',
        'private',
        new Date(0).toISOString(),
        new Date(1000).toISOString(),
      );
    });
  });
  await c.shutdown();
  expect(c.histogram('aidlc_intent_duration')).toEqual([
    expect.objectContaining({ outcome: 'succeeded', count: 1, sum: 60 }),
  ]);
  expect(c.histogram('aidlc_gate_wait')).toEqual([]);
  expect(JSON.stringify(c.batches)).not.toContain('private');
});

it('isolates failed queue snapshots, measures empty queues and throttles polling', async ({
  onTestFinished,
}) => {
  const c = await localCollector(onTestFinished);
  const host = c.host('aidlc-intent-controller');
  const workers = vi.fn(async () => ({ depth: 3, oldestSeconds: 75 }));
  const readers = {
    workers,
    github: async () => {
      throw new Error('private');
    },
    'intent-signals': async () => ({ depth: 0, oldestSeconds: 0 }),
    private: workers,
  };
  await host.sampleQueues(readers);
  await host.sampleQueues(readers);
  expect(workers).toHaveBeenCalledOnce();
  await c.shutdown();
  expect(c.operations('queue.sample')).toEqual({ ok: 2, error: 1 });
  for (const [name, value] of [
    ['aidlc_queue_depth', 3],
    ['aidlc_queue_oldest_age', 75],
  ]) {
    expect(c.gauges(name)).toEqual({ workers: value, 'intent-signals': 0 });
  }
  expect(JSON.stringify(c.batches)).not.toContain('private');
});
