import { randomUUID } from 'node:crypto';
export const artifactScope = async (platform) => {
  const scope = { projectId: randomUUID(), intentId: randomUUID() };
  await platform.knowledge.createProject({
    projectId: scope.projectId,
    name: 'Artifact contracts',
  });
  await platform.knowledge.ensureIntent({ ...scope, title: 'Artifact identity' });
  return scope;
};
export const artifact = (id, stage, content = '# Original\n') => ({
  id,
  artifactType: 'plan',
  title: id,
  content,
  provenance: { stageInstanceId: stage },
});
export const humanArtifactScope = async (platform, model = {}) => {
  const scope = await artifactScope(platform);
  const owner = await platform.identities.resolve({
    issuer: 'https://edit.example.invalid',
    subject: randomUUID(),
  });
  const viewer = await platform.identities.resolve({
    issuer: 'https://edit.example.invalid',
    subject: randomUUID(),
  });
  await platform.membership.change({
    spaceId: scope.projectId,
    userId: owner,
    actorId: owner,
    role: 'owner',
    action: 'space-created',
  });
  await platform.membership.change({
    spaceId: scope.projectId,
    userId: viewer,
    actorId: owner,
    role: 'viewer',
    action: 'member-added',
  });
  await platform.membership.setStageRoleOverride({
    spaceId: scope.projectId,
    actorId: owner,
    override: false,
  });
  await platform.execution.createExecution({
    ...model,
    executionId: scope.intentId,
    ...scope,
    status: 'WAITING',
  });
  const source = await platform.knowledge.createArtifact(scope, artifact('source', 'source-stage'));
  const consumer = await platform.knowledge.createArtifact(
    scope,
    artifact('consumer', 'consumer-stage'),
  );
  await platform.knowledge.linkArtifacts(scope, {
    sourceId: consumer.logicalKey,
    targetId: source.logicalKey,
    relation: 'CONSUMES',
    provenance: { fixture: true },
  });
  return {
    scope,
    actor: { userId: owner, displayName: 'Editor' },
    viewer: { userId: viewer },
    source,
    consumer,
  };
};
