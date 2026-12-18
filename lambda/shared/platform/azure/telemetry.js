import { randomUUID } from 'node:crypto';
import { ROOT_CONTEXT, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import { resourceFromAttributes } from '@opentelemetry/resources';
import {
  BasicTracerProvider,
  BatchSpanProcessor,
  ParentBasedSampler,
  TraceIdRatioBasedSampler,
} from '@opentelemetry/sdk-trace-base';
import { MeterProvider, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { BatchLogRecordProcessor, LoggerProvider } from '@opentelemetry/sdk-logs';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http';
import { OTLPLogExporter } from '@opentelemetry/exporter-logs-otlp-http';
import { inTelemetryScope, traceFields, unobserved } from '../telemetry.js';

// Deliberately no auto-instrumentation, baggage, environment resource
// detection, request paths, SQL statements or exception serialization.
const operations = new Set([
  'api.request',
  'api.start',
  'api.answer',
  'api.draft',
  'api.cancel',
  'api.rewind',
  'api.recover',
  'intent.step',
  'intent.dispatch',
  'intent.worker',
  'intent.merge',
  'intent.repository',
  'github.delivery',
  'queue.sample',
  'workflow.claim',
  'intent.claim',
  'github.claim',
  'workflow.signal',
  'quorum.phase',
  'quorum.check',
  'quorum.model',
  'copilot.consent',
  'copilot.redeem',
  'worker.engine',
  'worker.mcp',
  'yjs.authenticate',
  'yjs.save',
  'yjs.load',
  'events.publish',
  'storage.cleanup',
]);
const outcomes = new Map([
  ['WAITING', 'waiting'],
  ['WAITING_FOR_HUMAN', 'waiting'],
  ['FAILED', 'error'],
  ['CANCELLED', 'cancelled'],
  ['SUCCEEDED', 'succeeded'],
  ['SUPERSEDED', 'superseded'],
  ['retry', 'retry'],
  ['pending', 'pending'],
  ['stopped', 'stopped'],
  ['idle', 'idle'],
  ['done', 'done'],
]);
function outcome(value) {
  if (value === false) return 'retry';
  if (value?.status === 401 || value?.status === 403) return 'denied';
  if (value?.status >= 500 || value?.ok === false) return 'error';
  if (value?.status >= 400) return 'rejected';
  return outcomes.get(value?.state ?? value) ?? 'ok';
}

function parentContext(value) {
  const parts =
    typeof value === 'string' && /^00-([0-9a-f]{32})-([0-9a-f]{16})-(0[01])$/.exec(value);
  if (!parts) return;
  const parent = {
    traceId: parts[1],
    spanId: parts[2],
    traceFlags: Number(parts[3]),
    isRemote: true,
  };
  if (trace.isSpanContextValid(parent)) return parent;
}

function configuration(env) {
  let endpoint;
  try {
    endpoint = new URL(env.OTEL_EXPORTER_OTLP_ENDPOINT);
  } catch {}
  const environment = env.AIDLC_OTEL_ENVIRONMENT;
  const ratio = env.OTEL_TRACES_SAMPLER_ARG ?? '1';
  if (
    env.AIDLC_OTEL_ENABLED !== 'true' ||
    !endpoint ||
    (endpoint.protocol !== 'https:' &&
      !(endpoint.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(endpoint.hostname))) ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash ||
    !/^[a-z][a-z0-9-]{0,31}$/.test(environment ?? '') ||
    !/^(?:0(?:\.\d+)?|1(?:\.0+)?)$/.test(ratio)
  )
    throw new TypeError('Configure an HTTPS OTLP collector, environment and sampling ratio');
  return { base: endpoint.href.replace(/\/$/, ''), environment, ratio: Number(ratio) };
}

// No global providers: the Functions host, Azure clients and application
// telemetry may coexist without collecting any unreviewed third-party data.
export function createTelemetry(service, env = process.env) {
  if (
    env.AIDLC_OTEL_ENABLED === undefined ||
    env.AIDLC_OTEL_ENABLED === 'false' ||
    env.OTEL_SDK_DISABLED === 'true'
  )
    return unobserved;
  const { base, environment, ratio } = configuration(env);
  const resource = resourceFromAttributes({
    'service.name': service,
    'service.instance.id': randomUUID(),
    'deployment.environment.name': environment,
  });
  const options = (signal) => ({
    url: base + '/v1/' + signal,
    timeoutMillis: 3000,
    concurrencyLimit: 2,
  });
  const batch = {
    maxQueueSize: 512,
    maxExportBatchSize: 128,
    scheduledDelayMillis: 2000,
    exportTimeoutMillis: 4000,
  };
  const traces = new BasicTracerProvider({
    resource,
    sampler: new ParentBasedSampler({ root: new TraceIdRatioBasedSampler(ratio) }),
    spanProcessors: [new BatchSpanProcessor(new OTLPTraceExporter(options('traces')), batch)],
  });
  const logs = new LoggerProvider({
    resource,
    processors: [
      new BatchLogRecordProcessor({
        exporter: new OTLPLogExporter(options('logs')),
        ...batch,
      }),
    ],
  });
  const metrics = new MeterProvider({
    resource,
    readers: [
      new PeriodicExportingMetricReader({
        exporter: new OTLPMetricExporter(options('metrics')),
        exportIntervalMillis: 30000,
        exportTimeoutMillis: 5000,
      }),
    ],
  });
  const tracer = traces.getTracer('aidlc');
  const logger = logs.getLogger('aidlc');
  const meter = metrics.getMeter('aidlc');
  const calls = meter.createCounter('aidlc_operations');
  const duration = meter.createHistogram('aidlc_operation_duration', {
    unit: 's',
    advice: {
      explicitBucketBoundaries: [0.005, 0.025, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 240],
    },
  });
  const elapsedHistogram = (name, boundaries) =>
    meter.createHistogram(name, {
      unit: 's',
      advice: { explicitBucketBoundaries: boundaries },
    });
  const workerTime = elapsedHistogram(
    'aidlc_worker_duration',
    [1, 5, 15, 30, 60, 120, 300, 600, 1200, 1800, 3600, 7200],
  );
  const longWait = [1, 10, 60, 300, 900, 3600, 14400, 43200, 86400, 259200, 604800, 2592000];
  const gateWait = elapsedHistogram('aidlc_gate_wait', longWait);
  const intentTime = elapsedHistogram('aidlc_intent_duration', longWait);
  const usage = meter.createCounter('aidlc_model_usage');
  const labels = { aidlc_service: service, aidlc_environment: environment };
  const connections = meter.createGauge('aidlc_yjs_connections');
  const documents = meter.createGauge('aidlc_yjs_documents');
  const capacity = meter.createGauge('aidlc_yjs_capacity_percent');
  const events = meter.createCounter('aidlc_yjs_events');
  // The existing singleton relay timer samples its own route. Avoid querying
  // PostgreSQL from every Functions replica during metric export.
  const queueDepth = meter.createObservableGauge('aidlc_queue_depth');
  const queueAge = meter.createObservableGauge('aidlc_queue_oldest_age', { unit: 's' });
  const snapshots = new Map();
  let nextSample = 0;
  meter.addBatchObservableCallback(
    (observer) => {
      for (const [queue, snapshot] of snapshots) {
        if (performance.now() - snapshot.at > 90000) continue;
        const attributes = { ...labels, queue };
        observer.observe(queueDepth, snapshot.depth, attributes);
        observer.observe(queueAge, snapshot.oldestSeconds, attributes);
      }
    },
    [queueDepth, queueAge],
  );
  const telemetry = {
    async sampleQueues(readers) {
      if (performance.now() < nextSample) return;
      nextSample = performance.now() + 60000;
      // A failed query must not block delivery or report an empty queue.
      await Promise.allSettled(
        ['intent-signals', 'quorum-signals', 'workers', 'github']
          .filter((name) => readers[name])
          .map((name) =>
            telemetry.run('queue.sample', async () => {
              snapshots.delete(name);
              const { depth, oldestSeconds } = await readers[name]();
              if (
                !Number.isSafeInteger(depth) ||
                depth < 0 ||
                !Number.isFinite(oldestSeconds) ||
                oldestSeconds < 0
              )
                throw new Error('Invalid queue sample');
              snapshots.set(name, { depth, oldestSeconds, at: performance.now() });
            }),
          ),
      );
    },
    collaboration(values) {
      connections.record(values.Connections, labels);
      documents.record(values.Documents, labels);
      capacity.record(values.CapacityUtilization, labels);
      for (const event of ['Updates', 'PersistenceErrors', 'RejectedConnections'])
        events.add(values[event], { ...labels, event });
    },
    async run(operation, execute, { parent, kind = SpanKind.INTERNAL } = {}) {
      if (!operations.has(operation)) return execute();
      const startTime = Date.now();
      const started = performance.now();
      let context = ROOT_CONTEXT;
      let span;
      // An activity/worker may only learn its trusted parent when the
      // controller reads and verifies the run. Preserve the full start time.
      const open = () => (span ??= tracer.startSpan(operation, { kind, startTime }, context));
      const scope = {
        telemetry,
        resume(value) {
          const ancestor = parentContext(value);
          if (!ancestor) return;
          if (span || trace.getSpanContext(context)) return;
          context = trace.setSpanContext(ROOT_CONTEXT, ancestor);
        },
        traceparent() {
          const { traceId, spanId, traceFlags } = open().spanContext();
          return '00-' + traceId + '-' + spanId + '-0' + (traceFlags & 1);
        },
        timing(metric, category, seconds) {
          if (metric === 'gate') {
            if (['question', 'approval', 'validation', 'review-verdict'].includes(category))
              gateWait.record(seconds, { ...labels, gate_kind: category });
            return;
          }
          const result = outcomes.get(category);
          if (!result) return;
          if (metric === 'worker') {
            if (result === 'error') scope.failed = true;
            workerTime.record(seconds, { ...labels, outcome: result });
          } else if (metric === 'intent') {
            intentTime.record(seconds, { ...labels, outcome: result });
          }
        },
        usage(samples) {
          for (const { metrics: values } of samples)
            for (const category of [
              'tokensInput',
              'tokensOutput',
              'tokensCacheRead',
              'tokensCacheWrite',
              'credits',
            ])
              if (Number.isFinite(values[category]) && values[category] > 0)
                usage.add(values[category], { ...labels, category });
        },
      };
      scope.resume(parent ?? traceFields().traceparent);
      let result = 'error';
      try {
        const value = await inTelemetryScope(scope, execute);
        result = scope.failed
          ? 'error'
          : operation.endsWith('.claim') &&
              (value == null || (Array.isArray(value) && !value.length))
            ? 'idle'
            : outcome(value);
        return value;
      } finally {
        const elapsed = (performance.now() - started) / 1000;
        const attributes = { ...labels, operation, outcome: result };
        // Empty polls count as a heartbeat without a span or log per timer tick.
        if (result === 'idle' && !span) {
          calls.add(1, attributes);
          duration.record(elapsed, attributes);
        } else {
          const active = open();
          active.setAttributes(attributes);
          if (result === 'error' || result === 'retry')
            active.setStatus({ code: SpanStatusCode.ERROR });
          const ctx = trace.setSpan(ROOT_CONTEXT, active);
          calls.add(1, attributes, ctx);
          duration.record(elapsed, attributes, ctx);
          if (
            active.isRecording() ||
            result === 'error' ||
            result === 'denied' ||
            result === 'retry'
          ) {
            const failed = result === 'error' || result === 'retry';
            logger.emit({
              context: ctx,
              body: operation,
              attributes,
              severityText: failed ? 'ERROR' : 'INFO',
              severityNumber: failed ? 17 : 9,
            });
          }
          active.end();
        }
      }
    },
    http(operation, handler) {
      return (request, ...args) =>
        telemetry.run(
          operation,
          async () => {
            const response = await handler(request, ...args);
            if (!operation.startsWith('api.') || [401, 403].includes(response.status))
              return response;
            const traceId = traceFields().traceparent?.split('-')[1];
            return traceId
              ? {
                  ...response,
                  headers: {
                    ...response.headers,
                    'X-AIDLC-Trace-Id': traceId,
                    'Access-Control-Expose-Headers': 'X-AIDLC-Trace-Id',
                  },
                }
              : response;
          },
          { kind: SpanKind.SERVER },
        );
    },
    async shutdown() {
      await Promise.allSettled([traces.shutdown(), logs.shutdown(), metrics.shutdown()]);
    },
  };
  return telemetry;
}

// Functions indexes multiple handlers in the same process. Register one
// bounded flush per host, never a provider per invocation.
export function functionTelemetry(app, service, env = process.env) {
  const telemetry = createTelemetry(service, env);
  if (telemetry !== unobserved) app.hook.appTerminate(() => telemetry.shutdown());
  return telemetry;
}
