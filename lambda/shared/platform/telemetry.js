import { AsyncLocalStorage } from 'node:async_hooks';

// Keep the SDK out of the shared storage and worker dependency graphs. The
// trusted host owns one provider set. Each concurrent operation owns its scope.
const current = new AsyncLocalStorage();

export const unobserved = Object.freeze({
  run: (_name, execute) => execute(),
  http: (_name, handler) => handler,
  collaboration: () => {},
  shutdown: async () => {},
});

export function inTelemetryScope(scope, execute) {
  return current.run(scope, execute);
}

export function observe(name, execute, options) {
  return (current.getStore()?.telemetry ?? unobserved).run(name, execute, options);
}

// Only private controller records carry the W3C parent. No trace metadata
// is added to Durable inputs, capability grants, prompts or worker payloads.
export function traceFields() {
  const traceparent = current.getStore()?.traceparent();
  return traceparent ? { traceparent } : {};
}

export function resumeTrace(record) {
  current.getStore()?.resume(record?.traceparent);
}

export function recordUsage(samples) {
  current.getStore()?.usage(samples);
}

// A transport acknowledgement or successful cleanup can follow a failed
// attempt. Preserve the caller's response and mark only this operation.
export function markOperationFailed() {
  const scope = current.getStore();
  if (scope) scope.failed = true;
}

// The transaction can retry after a serialization conflict. Buffer only
// measurements for this attempt, never a callback that can mutate state.
const timings = new WeakMap();

export function timeOnCommit(client, metric, category, start, end) {
  const scope = current.getStore();
  if (!scope || !start || !end) return;
  const seconds = (Date.parse(end) - Date.parse(start)) / 1000;
  if (!Number.isFinite(seconds) || seconds < 0) return;
  if (!timings.has(client)) timings.set(client, []);
  timings.get(client).push({ scope, metric, category, seconds });
}

export function finishTimings(client, committed) {
  const pending = timings.get(client);
  if (!pending) return;
  timings.delete(client);
  if (!committed) return;
  for (const { scope, metric, category, seconds } of pending) {
    try {
      scope.timing(metric, category, seconds);
    } catch {
      // A telemetry failure must never retry or disguise a committed write.
    }
  }
}
