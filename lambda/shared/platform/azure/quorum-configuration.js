import { createHash } from 'node:crypto';
import { PlatformError } from '../contracts.js';

export function quorumModelConfiguration(env, taskHub) {
  const origin = env.QUORUM_MODEL_ORIGIN;
  const audience = env.QUORUM_MODEL_AUDIENCE;
  const oauthClientId = env.COPILOT_OAUTH_CLIENT_ID;
  const clientId = env.AZURE_CONTROL_CLIENT_ID;
  const tenantId = env.ENTRA_TENANT_ID;
  if (
    env.AZURE_QUORUM_ENABLED !== 'true' ||
    env.PLATFORM_PROVIDER !== 'azure' ||
    !/^[A-Za-z][A-Za-z0-9]{2,44}$/.test(taskHub.name ?? '') ||
    !/^[a-z0-9]{3,24}$/.test(taskHub.account ?? '') ||
    !/^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(origin ?? '') ||
    !URL.canParse(origin) ||
    new URL(origin).origin !== origin ||
    !/^[a-zA-Z0-9._-]+$/.test(oauthClientId ?? '') ||
    ![clientId, tenantId, audience].every((id) =>
      /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(id ?? ''),
    ) ||
    audience === env.ENTRA_API_AUDIENCE ||
    audience === clientId
  )
    throw new PlatformError(
      'QUORUM_CONFIGURATION_REQUIRED',
      'Configure the private Quorum model service and identity',
      503,
    );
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
      ]),
    )
    .digest('hex');
  return { taskHub, origin, audience, tenantId, clientId, profile: { route, oauthClientId } };
}
