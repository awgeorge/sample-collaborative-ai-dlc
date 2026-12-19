import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { load } from 'js-yaml';
import { localCollector } from '../../lambda/shared/platform/test/telemetry-fixture.js';
import {
  recordUsage,
  timeOnCommit,
  finishTimings,
} from '../../lambda/shared/platform/telemetry.js';

const loadAsset = (name) =>
  readFile(new URL('../../infra/azure/observability/' + name, import.meta.url), 'utf8');

test('Grafana and alert selectors use the exported OTLP instruments and bounded labels', async (t) => {
  const receiver = await localCollector((fn) => t.after(fn));
  const host = receiver.host('aidlc-api');
  await host.run('api.start', async () => {
    recordUsage([{ metrics: { tokensInput: 3, tokensOutput: 1 } }]);
    const transaction = {};
    for (const [metric, category] of [
      ['worker', 'SUCCEEDED'],
      ['intent', 'SUCCEEDED'],
      ['gate', 'question'],
    ]) {
      timeOnCommit(transaction, metric, category, '2026-01-01T00:00:00Z', '2026-01-01T00:01:00Z');
    }
    finishTimings(transaction, true);
    return 'retry';
  });
  await host.sampleQueues({ workers: async () => ({ depth: 3, oldestSeconds: 400 }) });
  host.collaboration({
    Connections: 2,
    Documents: 1,
    CapacityUtilization: 85,
    Updates: 1,
    PersistenceErrors: 0,
    RejectedConnections: 0,
  });
  await receiver.shutdown();

  const series = new Map();
  for (const { name, unit, sum, gauge, histogram } of receiver.metrics()) {
    const suffix = (unit === 's' ? '_seconds' : '') + (sum ? '_total' : histogram ? '_bucket' : '');
    const point = (sum ?? gauge ?? histogram).dataPoints[0];
    series.set(
      name + suffix,
      point.attributes.map((a) => a.key),
    );
  }
  const dashboard = JSON.parse(await loadAsset('grafana.json'));
  const variables = new Map(dashboard.templating.list.map((v) => [v.name, v]));
  const panels = dashboard.panels;
  const expressions = [];
  assert.equal(new Set(panels.map((p) => p.id)).size, panels.length);
  const cells = new Set();
  for (const panel of panels) {
    const { x, y, w, h } = panel.gridPos;
    assert.ok(x >= 0 && x + w <= 24 && w > 0 && h > 0);
    for (let r = y; r < y + h; r++)
      for (let c = x; c < x + w; c++) {
        const key = r * 24 + c;
        assert.ok(!cells.has(key), panel.title);
        cells.add(key);
      }
    const { type, uid } = panel.datasource;
    assert.equal(variables.get(uid.slice(1)).query, type);
    for (const target of panel.targets) {
      assert.match(target.expr ?? target.query, /\$environment/);
      if (type === 'prometheus') expressions.push(target.expr);
    }
  }
  assert.match(variables.get('environment').query, /aidlc_operations_total, aidlc_environment/);
  const logQuery = panels.find((p) => p.datasource.type === 'loki').targets[0].expr;
  const search = panels.find((p) => p.datasource.type === 'tempo');
  assert.equal(search.type, 'table');
  const traceQuery = search.targets[0].query;
  for (const { key } of receiver
    .logs()[0]
    .attributes.filter((a) => ['outcome', 'aidlc_environment'].includes(a.key)))
    assert.ok(logQuery.includes(key));
  assert.match(logQuery, /service_name/);
  assert.match(traceQuery, /resource\.deployment\.environment\.name/);
  const rules = load(await loadAsset('alerts.yaml')).groups.flatMap((g) => g.rules);
  assert.equal(new Set(rules.map((r) => r.alert)).size, 5);
  assert.ok(expressions.every((query) => !query.includes('credits')));
  expressions.push(...rules.map((r) => r.expr));
  const used = new Set();
  for (const expr of expressions) {
    const match = expr.match(/(aidlc_(?!service\b|environment\b)\w+)(?:\{([^}]+)\})?/);
    assert.ok(match, expr);
    const [, name, selector = ''] = match;
    assert.ok(series.has(name), name);
    for (const [, label] of selector.matchAll(/(\w+)=/g))
      assert.ok(series.get(name).includes(label), expr);
    const grouping = expr.match(/by \(([^)]+)\)/)?.[1];
    for (const label of grouping?.split(/,\s*/) ?? []) {
      if (label === 'le') assert.ok(name.endsWith('_bucket'));
      else assert.ok(series.get(name).includes(label), expr);
    }
    used.add(name);
  }
  assert.deepEqual(used, new Set(series.keys()));
});

test('collector routes each signal over the same private TLS listener to the configured Grafana gateway', async () => {
  const config = load(await loadAsset('collector.yaml'));
  const http = config.receivers.otlp.protocols.http;
  assert.match(http.endpoint, /AIDLC_COLLECTOR_ADDRESS/);
  assert.ok(http.tls.cert_file && http.tls.key_file);
  const gateway = config.exporters['otlphttp/grafana'];
  assert.equal(gateway.endpoint, '${env:GRAFANA_OTLP_ENDPOINT}');
  assert.equal(gateway.headers.Authorization, '${env:GRAFANA_OTLP_AUTHORIZATION}');
  for (const signal of ['traces', 'metrics', 'logs']) {
    const pipeline = config.service.pipelines[signal];
    assert.deepEqual(pipeline.receivers, ['otlp']);
    assert.deepEqual(pipeline.processors, ['memory_limiter', 'batch']);
    assert.deepEqual(pipeline.exporters, ['otlphttp/grafana']);
  }
});
