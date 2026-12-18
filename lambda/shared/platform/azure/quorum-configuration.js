import { createHash } from 'node:crypto';
import { keyReference } from './grants.js';
import { PlatformError } from '../contracts.js';

export const isApplicationId = (id) => /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(id ?? '');

export const isSessionPoolOrigin = (origin) =>
  typeof origin === 'string' &&
  /^https:\/\/(?:[a-z0-9-]{1,63}\.){3}azurecontainerapps\.io$/.test(origin) &&
  URL.canParse(origin) &&
  new URL(origin).origin === origin;

export const isQuorumPoolOrigin = isSessionPoolOrigin;

function sessionConfiguration(env) {
  const poolOrigin = env.QUORUM_SESSION_POOL_ORIGIN;
  const keyId = env.QUORUM_SESSION_SIGNING_KEY_ID;
  if (poolOrigin === undefined && keyId === undefined) return undefined;
  if (!isQuorumPoolOrigin(poolOrigin) || poolOrigin === env.QUORUM_MODEL_ORIGIN || !keyId)
    throw new TypeError('Configure a dedicated Quorum pool and versioned signing key');
  const key = keyReference(keyId);
  if (keyId !== key.origin + '/keys/' + key.name + '/' + key.version)
    throw new TypeError('Configure an exact Quorum signing key URL');
  return { poolOrigin, keyId };
}

export function quorumModelConfiguration(env, taskHub) {
  const origin = env.QUORUM_MODEL_ORIGIN;
  const audience = env.QUORUM_MODEL_AUDIENCE?.toLowerCase();
  const oauthClientId = env.COPILOT_OAUTH_CLIENT_ID;
  const clientId = env.AZURE_CONTROL_CLIENT_ID?.toLowerCase();
  const tenantId = env.ENTRA_TENANT_ID?.toLowerCase();
  if (
    env.AZURE_QUORUM_ENABLED !== 'true' ||
    env.PLATFORM_PROVIDER !== 'azure' ||
    !/^[A-Za-z][A-Za-z0-9]{2,44}$/.test(taskHub.name ?? '') ||
    !/^[a-z0-9]{3,24}$/.test(taskHub.account ?? '') ||
    !/^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(origin ?? '') ||
    !URL.canParse(origin) ||
    new URL(origin).origin !== origin ||
    !/^[a-zA-Z0-9._-]+$/.test(oauthClientId ?? '') ||
    ![clientId, tenantId, audience].every(isApplicationId) ||
    audience === env.ENTRA_API_AUDIENCE?.toLowerCase() ||
    audience === clientId
  )
    throw new PlatformError(
      'QUORUM_CONFIGURATION_REQUIRED',
      'Configure the private Quorum model service and identity',
      503,
    );
  const session = sessionConfiguration(env);
  const route = createHash('sha256')
    .update(
      JSON.stringify([
        taskHub.name,
        taskHub.account,
        origin,
        audience,
        tenantId,
        clientId,
        oauthClientId,
        // Preserve the route hash of existing injected runners during drain.
        ...(session ? [session.poolOrigin, session.keyId] : []),
      ]),
    )
    .digest('hex');
  return {
    taskHub,
    origin,
    audience,
    tenantId,
    clientId,
    session,
    profile: { route, oauthClientId },
  };
}
