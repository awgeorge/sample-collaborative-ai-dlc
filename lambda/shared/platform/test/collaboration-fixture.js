import { randomUUID, randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeAll, expect } from 'vitest';
import { BlobServiceClient } from '@azure/storage-blob';
import { generateKeyPair, exportJWK, createLocalJWKSet, SignJWT } from 'jose';
import { createDatabase } from '../postgres/database.js';
import { createPostgresPlatform } from '../postgres/index.js';
import { createAzureBlobStore } from '../azure/blob.js';
import { createEntraIdentity } from '../azure/identity.js';
import { createCollaborationAccess } from '../collaboration.js';
import { PostgresStore } from '../../../yjs-server/postgres-store.js';
import { createPlatformCollaborationServer } from '../../../yjs-server/platform-service.js';
import { readConfig } from '../../../yjs-server/config.js';
import { connectClient } from '../../../yjs-server/test/helpers.js';

const secret = randomBytes(32).toString('base64url');
const tenantId = '11111111-2222-3333-4444-555555555555';
const audience = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const issuer = `https://login.microsoftonline.com/${tenantId}/v2.0`;
let pool, container, platform, access, privateKey;
const clients = [],
  servers = [];
beforeAll(async () => {
  pool = createDatabase({
    provider: 'local',
    connectionString: process.env.PLATFORM_TEST_DATABASE,
  });
  const service = BlobServiceClient.fromConnectionString(process.env.PLATFORM_TEST_BLOB_CONNECTION);
  container = service.getContainerClient(`collaboration-test-${randomUUID()}`);
  await container.create();
  const blobs = createAzureBlobStore({ service, containerName: container.containerName });
  const stored = await createPostgresPlatform({
    provider: 'local',
    pool,
    blobs,
    binding: {
      provider: 'local',
      adapterVersion: 1,
      schemaVersion: 1,
      workflowHost: 'contract-test',
      workflowVersion: '1',
      runtimeProfile: 'no-inference',
    },
  });
  const keys = await generateKeyPair('RS256');
  privateKey = keys.privateKey;
  platform = {
    ...stored,
    identity: createEntraIdentity({
      tenantId,
      audience,
      requiredScope: 'access_as_user',
      adminRole: 'Platform.Admin',
      identities: stored.identities,
      keySet: createLocalJWKSet({
        keys: [{ ...(await exportJWK(keys.publicKey)), kid: 'collaboration-test' }],
      }),
    }),
  };
  access = createCollaborationAccess(platform, { secret });
});
afterEach(async () => {
  for (const client of clients.splice(0)) client.close();
  for (const server of servers.splice(0)) await server.close();
});
afterAll(async () => {
  await container?.delete();
  await pool?.end();
});
const user = async (name) => {
  const jwt = await new SignJWT({ tid: tenantId, ver: '2.0', scp: 'access_as_user', name })
    .setProtectedHeader({ alg: 'RS256', kid: 'collaboration-test' })
    .setIssuer(issuer)
    .setAudience(audience)
    .setSubject(randomUUID())
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(privateKey);
  return { ...(await platform.identity.validateAccessToken(jwt)), jwt };
};
const start = async (telemetry, singleReplica = false) => {
  const server = createPlatformCollaborationServer({
    telemetry,
    platform,
    store: new PostgresStore({ pool, blobs: platform.blobs }),
    secret,
    singleReplica,
    id: singleReplica ? undefined : randomUUID(),
    allowLoopback: !singleReplica,
    config: {
      ...readConfig({ YJS_BIND_HOST: '127.0.0.1', YJS_CLUSTER_ENABLED: 'true' }),
      port: 0,
      saveMs: 25,
      shutdownMs: 2000,
    },
    logger: { log() {}, warn() {}, error() {} },
  });
  servers.push(server);
  await server.listen();
  return server;
};
const join = async (server, document, who, scope) => {
  const signed = await access.issueToken(who, scope);
  expect(signed.exp).toBeLessThanOrEqual(who.expiresAt);
  const client = await connectClient(server, document, {
    user: who.displayName,
    jwt: who.jwt,
    token: signed.token,
  });
  clients.push(client);
  return client;
};

async function sharedDraft() {
  const owner = await user('Owner'),
    member = await user('Member'),
    viewer = await user('Viewer');
  const projectId = randomUUID();
  await platform.knowledge.createProject({
    projectId,
    name: 'Persistent collaboration',
    settings: { kind: 'v2' },
  });
  for (const [who, role] of [
    [owner, 'owner'],
    [member, 'member'],
    [viewer, 'viewer'],
  ])
    await platform.membership.change({
      spaceId: projectId,
      userId: who.userId,
      actorId: owner.userId,
      role,
      action: role === 'owner' ? 'space-created' : 'member-added',
    });
  const meta = await platform.execution.createBusinessDraft({
    projectId,
    userId: owner.userId,
    input: { draftOnly: true, title: 'Draft' },
  });
  await platform.knowledge.ensureIntent({ projectId, intentId: meta.intentId, title: 'Draft' });
  const scope = { projectId, intentId: meta.intentId };
  const document = `intent-draft-${meta.intentId}`;
  return { owner, member, viewer, projectId, scope, document };
}

export { pool, platform, tenantId, audience, access, start, join, user, sharedDraft };
