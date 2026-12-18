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
