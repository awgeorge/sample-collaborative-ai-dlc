// The controller and worker independently construct the same fixed routes.
// Only the controller can choose the pool. A job cannot choose a provider
// or send its stage grant or redemption claim to a different destination.
export const intentRoutes = Object.freeze({
  engine: 'intent/engine',
  mcp: 'intent/mcp',
  copilot: 'intent/copilot',
});

export function intentFunctionOrigin(origin) {
  if (
    typeof origin !== 'string' ||
    !/^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)?\.azurewebsites\.net$/.test(origin) ||
    /\.(?:scm|privatelink)\.azurewebsites\.net$/.test(origin) ||
    new URL(origin).origin !== origin
  )
    throw new TypeError('A pinned HTTPS intent Functions origin is required');
  return origin;
}

export function hostedIntentEndpoints(env) {
  const gateway = intentFunctionOrigin(env.INTENT_GATEWAY_ORIGIN);
  const broker = intentFunctionOrigin(env.INTENT_BROKER_ORIGIN);
  if (broker === gateway)
    throw new TypeError('Separate gateway and redemption origins are required');
  return {
    engineEndpoint: gateway + '/api/' + intentRoutes.engine,
    mcpEndpoint: gateway + '/api/' + intentRoutes.mcp,
    copilotEndpoint: broker + '/api/' + intentRoutes.copilot,
  };
}

export function intentRuntimeVersion(value) {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value))
    throw new TypeError('A pinned intent runtime digest is required');
  return value;
}
