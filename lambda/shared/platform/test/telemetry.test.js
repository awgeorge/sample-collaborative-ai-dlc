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
