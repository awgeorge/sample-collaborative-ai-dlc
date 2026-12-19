import { randomUUID } from 'node:crypto';
import { vi } from 'vitest';
import { createCopilotAuthorizationRepository } from '../postgres/copilot-authorizations.js';
import { connectedCopilotBinding } from '../copilot-authorization.js';
import { intentFixture } from './intent-fixture.js';

export async function copilotFixture(platform, pool, stages = [{}], overrides = {}) {
  const newUser = () =>
    platform.identities.resolve({ issuer: 'https://issuer.invalid', subject: randomUUID() });
  const userId = await newUser();
  const owner = await newUser();
  const repository = createCopilotAuthorizationRepository(pool);
  const connection = {
    status: 'connected',
    oauthClientId: randomUUID(),
    githubUserId: randomUUID(),
    connectionId: randomUUID(),
  };
  const tokens = new Map();
  const connect = async (expectedRevision, changes = {}) => {
    const version = randomUUID().replaceAll('-', '');
    tokens.set(version, 'ghu_' + randomUUID().replaceAll('-', ''));
    return repository.connect({
      userId,
      expectedRevision,
      connection: { ...connection, secretReference: { name: 'test', version }, ...changes },
    });
  };
  const credentialBinding = connectedCopilotBinding(await connect(0), Date.now());
  const secrets = { get: vi.fn(async (ref) => tokens.get(ref.version)) };
  const f = await intentFixture(platform, stages, {
    agentCli: 'copilot',
    startedBy: userId,
    credentialBinding,
    cliModels: { copilot: 'selected-model' },
    ...overrides,
  });
  const spaceId = f.scope.projectId;
  await platform.membership.change({
    spaceId,
    userId: owner,
    actorId: owner,
    role: 'owner',
    action: 'space-created',
  });
  const setRole = async (role) =>
    platform.membership.change({
      spaceId,
      userId,
      actorId: owner,
      role,
      action: role ? 'member-added' : 'member-removed',
      before: await platform.membership.get(spaceId, userId),
    });
  await setRole('member');
  return {
    ...f,
    secrets,
    userId,
    role: setRole,
    connect,
    tokens,
    oauthClientId: connection.oauthClientId,
    revoke: () => repository.revoke({ userId, expectedRevision: 1 }),
  };
}
