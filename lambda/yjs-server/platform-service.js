import { unobserved } from '../shared/platform/telemetry.js';
import { createCollaborationAccess } from '../shared/platform/collaboration.js';
import { createCollaborationServer, validateOwnerAddress } from './service.js';
import { ClusterCoordinator } from './cluster.js';

/** Reuse the production Yjs protocol, ownership transfer and persistence code. */
export function createPlatformCollaborationServer({
  platform,
  store,
  secret,
  config,
  singleReplica = false,
  id,
  address,
  logger = console,
  telemetry = unobserved,
  allowLoopback = false,
}) {
  if (!platform.identity || !store || !config.clusterEnabled)
    throw new Error('Identity, persistent storage and clustered ownership are required');
  // Container Apps can briefly overlap revisions. Keep unique process IDs and
  // durable leases, but never advertise a replica or forward client credentials.
  if (singleReplica && (id !== undefined || address !== undefined))
    throw new Error('Single-replica mode cannot use a fixed identity or peer address');
  if (!singleReplica && !allowLoopback) validateOwnerAddress(address);
  const access = createCollaborationAccess(platform, { secret });
  const cluster = new ClusterCoordinator({ store, id, address, singleReplica, logger });
  return createCollaborationServer({
    config,
    cluster,
    logger,
    allowLoopback,
    secret,
    onMetrics: telemetry.collaboration,
    observeAuthentication: (authenticate) => telemetry.run('yjs.authenticate', authenticate),
    verifyJwt: async (token) => {
      const user = await platform.identity.validateAccessToken(token);
      return { sub: user.userId, exp: user.expiresAt };
    },
    authorize: access.lookup,
    authorizeMessage: access.lookup,
    // Direct database authorization must observe canonical run/role changes on
    // every frame; the AWS Lambda permission-cache default remains unchanged.
    stagePermissionCacheMs: 0,
    authorizeOutbound: true,
  });
}
