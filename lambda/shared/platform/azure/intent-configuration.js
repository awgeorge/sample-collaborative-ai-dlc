import { keyReference } from './grants.js';
import { isApplicationId } from './quorum-configuration.js';
import { hostedIntentEndpoints, intentFunctionOrigin } from './intent-routes.js';

const roles = ['CONTROLLER', 'GATEWAY', 'BROKER'];

// Existing standalone redemption hosts can adopt the other role IDs and
// origins when joined to a hosted deployment. New hosts require the full set.
export function intentHostConfiguration(env, role) {
  const enabled = env['AZURE_INTENT_' + role + '_ENABLED'];
  if (enabled === undefined || enabled === 'false') return;
  const standalone =
    role === 'BROKER' &&
    env.INTENT_BROKER_ORIGIN === undefined &&
    env.INTENT_GATEWAY_ORIGIN === undefined;
  const ids = roles.map((name) => env['AZURE_INTENT_' + name + '_CLIENT_ID']);
  const clientId = env['AZURE_INTENT_' + role + '_CLIENT_ID'];
  const required = standalone ? [clientId] : ids;
  const others = [
    env.AZURE_CONTROL_CLIENT_ID,
    env.AZURE_BROKER_CLIENT_ID,
    env.AZURE_QUORUM_CLIENT_ID,
  ];
  const all = ids.filter((id) => id !== undefined).map((id) => id.toLowerCase());
  if (
    enabled !== 'true' ||
    !roles.includes(role) ||
    roles.some((name) => name !== role && env['AZURE_INTENT_' + name + '_ENABLED'] === 'true') ||
    env.AZURE_QUORUM_ENABLED === 'true' ||
    ![...required, env.AZURE_CONTROL_CLIENT_ID, env.AZURE_BROKER_CLIENT_ID].every(
      isApplicationId,
    ) ||
    new Set(all).size !== all.length ||
    others.some((id) => all.includes(id?.toLowerCase())) ||
    !env.INTENT_SESSION_SIGNING_KEY_ID ||
    (role !== 'CONTROLLER' && !/^[a-zA-Z0-9._-]+$/.test(env.COPILOT_OAUTH_CLIENT_ID ?? ''))
  )
    throw new TypeError(
      'A separate private intent ' +
        role.toLowerCase() +
        ' identity and configuration are required',
    );
  const keyId = env.INTENT_SESSION_SIGNING_KEY_ID;
  const key = keyReference(keyId);
  if (
    keyId !== key.origin + '/keys/' + key.name + '/' + key.version ||
    keyId === env.QUORUM_SESSION_SIGNING_KEY_ID
  )
    throw new TypeError('A dedicated version-pinned intent signing key is required');
  if (standalone) return { clientId, keyId };
  const endpoints = hostedIntentEndpoints(env);
  const host = intentFunctionOrigin('https://' + env.WEBSITE_DEFAULT_HOSTNAME);
  if (
    role === 'CONTROLLER'
      ? [env.INTENT_GATEWAY_ORIGIN, env.INTENT_BROKER_ORIGIN].includes(host)
      : host !== env['INTENT_' + role + '_ORIGIN']
  )
    throw new TypeError('Wrong private intent host');
  return { clientId, keyId, endpoints };
}
