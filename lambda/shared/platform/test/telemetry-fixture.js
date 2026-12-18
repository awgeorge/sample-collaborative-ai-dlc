import { createServer } from 'node:http';
import { createTelemetry } from '../azure/telemetry.js';

// Capture the real OTLP/HTTP JSON wire format without a hosted collector.
export async function localCollector(onTestFinished, sample = '1', status = 200) {
  const batches = [];
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    batches.push({ path: request.url, body: JSON.parse(body) });
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end('{}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const hosts = [];
  const shutdown = () => Promise.all(hosts.splice(0).map((h) => h.shutdown()));
  onTestFinished(async () => {
    await shutdown();
    server.close();
  });
  const env = {
    AIDLC_OTEL_ENABLED: 'true',
    OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:' + server.address().port,
    AIDLC_OTEL_ENVIRONMENT: 'test',
    OTEL_TRACES_SAMPLER_ARG: sample,
  };
  const host = (service) => {
    const telemetry = createTelemetry(service, env);
    hosts.push(telemetry);
    return telemetry;
  };
  const records = (signal, items) =>
    batches.flatMap(({ body }) =>
      (body['resource' + signal] ?? []).flatMap((resource) =>
        resource['scope' + signal].flatMap((group) => group[items]),
      ),
    );
  return {
    batches,
    env,
    host,
    gauges(name) {
      return Object.fromEntries(
        records('Metrics', 'metrics')
          .filter((m) => m.name === name)
          .flatMap((m) =>
            m.gauge.dataPoints.map((point) => [
              point.attributes.find((a) => a.key === 'queue').value.stringValue,
              point.asDouble,
            ]),
          ),
      );
    },
    shutdown,
    spans: () => records('Spans', 'spans'),
    logs: () => records('Logs', 'logRecords'),
    metrics: () => records('Metrics', 'metrics'),
    histogram(name) {
      return records('Metrics', 'metrics')
        .filter((metric) => metric.name === name)
        .flatMap((metric) =>
          metric.histogram.dataPoints.map((point) => ({
            ...Object.fromEntries(point.attributes.map((a) => [a.key, a.value.stringValue])),
            count: Number(point.count),
            sum: point.sum,
          })),
        );
    },
    operations(name) {
      const counts = {};
      for (const metric of records('Metrics', 'metrics')) {
        if (metric.name !== 'aidlc_operations') continue;
        for (const point of metric.sum.dataPoints) {
          const labels = Object.fromEntries(
            point.attributes.map((a) => [a.key, a.value.stringValue]),
          );
          if (labels.operation === name)
            counts[labels.outcome] = (counts[labels.outcome] ?? 0) + point.asDouble;
        }
      }
      return counts;
    },
  };
}
