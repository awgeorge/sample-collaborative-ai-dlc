import { expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { localCollector } from './telemetry-fixture.js';
import { PostgresStore } from '../../../yjs-server/postgres-store.js';
import { verifySharedDraft } from '../../../yjs-server/qualification.js';
import { connectClient } from '../../../yjs-server/test/helpers.js';
import { pool, platform, access, start, join, user, sharedDraft } from './collaboration-fixture.js';

it('qualifies draft editing without changing authored text or retaining the probe on restart', async () => {
  const { owner, member, viewer, scope, document } = await sharedDraft();
  const server = await start(undefined, true);
  const client = await join(server, document, owner, scope);
  client.doc.getText('title').insert(0, 'Keep this title');
  await client.flush();
  async function url(who) {
    const { token } = await access.issueToken(who, scope);
    return `ws://127.0.0.1:${server.server.address().port}/yjs/${document}?token=${who.jwt}&docToken=${token}`;
  }
  const ownerUrl = await url(owner);
  await expect(verifySharedDraft({ ownerUrl, viewerUrl: await url(member) })).rejects.toThrow(
    /permissions/,
  );
  await verifySharedDraft({ ownerUrl, viewerUrl: await url(viewer) });
  client.close();
  await server.close();
  const restored = await join(await start(undefined, true), document, viewer, scope);
  expect(restored.doc.getText('title').toString()).toBe('Keep this title');
  expect(restored.doc.getMap('qualification').size).toBe(0);
});

it('syncs two authenticated members, denies viewers and revoked members, and restores after a real server restart', async () => {
  const { owner, member, viewer, projectId, scope, document } = await sharedDraft();
  const server = await start(undefined, true);
  const a = await join(server, document, owner, scope);
  const b = await join(server, document, member, scope);
  a.doc.getText('title').insert(0, 'Owner contribution. ');
  b.doc.getText('title').insert(0, 'Member contribution. ');
  await expect.poll(() => a.doc.getText('title').toString()).toContain('Member contribution.');
  await expect.poll(() => b.doc.getText('title').toString()).toContain('Owner contribution.');
  await a.flush();
  let agreed = a.doc.getText('title').toString();
  const readOnly = await join(server, document, viewer, scope);
  expect(readOnly.doc.getText('title').toString()).toBe(agreed);
  readOnly.doc.getText('title').insert(0, 'Forbidden viewer edit. ');
  await readOnly.sync();
  await a.flush();
  expect(a.doc.getText('title').toString()).toBe(agreed);
  const current = await platform.membership.get(projectId, member.userId);
  await platform.membership.change({
    spaceId: projectId,
    userId: member.userId,
    actorId: owner.userId,
    role: null,
    before: current,
    action: 'member-removed',
  });
  b.doc.getText('title').insert(0, 'Forbidden revoked edit. ');
  await expect.poll(() => b.ws.readyState).toBe(3);
  await platform.membership.change({
    spaceId: projectId,
    userId: viewer.userId,
    actorId: owner.userId,
    role: null,
    before: await platform.membership.get(projectId, viewer.userId),
    action: 'member-removed',
  });
  a.doc.getText('title').insert(0, 'Private edit after removal. ');
  await a.flush();
  await expect.poll(() => readOnly.ws.readyState).toBe(3);
  expect(readOnly.doc.getText('title').toString()).not.toContain('Private edit after removal.');
  agreed = a.doc.getText('title').toString();
  // A new revision must refuse connections to a live owner, then recover the
  // same durable draft once the old revision has drained.
  const restarted = await start(undefined, true);
  const members = await new PostgresStore({ pool, blobs: platform.blobs }).members(Date.now());
  const revisions = members.filter(({ id }) =>
    [server.cluster.id, restarted.cluster.id].includes(id),
  );
  expect(revisions).toHaveLength(2);
  for (const revision of revisions)
    expect(revision).toMatchObject({ address: null, acceptingDocuments: false });
  await expect(join(restarted, document, owner, scope)).rejects.toThrow(/503/);
  a.close();
  b.close();
  readOnly.close();
  await server.close();
  const recovered = await join(restarted, document, owner, scope);
  expect(recovered.doc.getText('title').toString()).toBe(agreed);
  await recovered.flush();
  await expect(access.issueToken(member, scope)).rejects.toMatchObject({ statusCode: 403 });
  await expect(
    access.issueToken(owner, { ...scope, projectId: randomUUID() }),
  ).rejects.toMatchObject({ statusCode: 403 });
  const record = await pool.query('SELECT data FROM document_leases WHERE document_id=$1', [
    document,
  ]);
  expect(record.rows[0].data.snapshotSequence).toBeGreaterThan(0);
});

it('never authorizes unknown rooms, another principal, stale tokens or started-draft writes', async ({
  onTestFinished,
}) => {
  const owner = await user('Scoped owner');
  const projectId = randomUUID();
  await platform.knowledge.createProject({
    projectId,
    name: 'Scoped tokens',
    settings: { kind: 'v2' },
  });
  await platform.membership.change({
    spaceId: projectId,
    userId: owner.userId,
    actorId: owner.userId,
    role: 'owner',
    action: 'space-created',
  });
  const meta = await platform.execution.createBusinessDraft({
    projectId,
    userId: owner.userId,
    input: { draftOnly: true, title: 'Not yet started' },
  });
  const scope = { projectId, intentId: meta.intentId };
  const target = {
    sub: owner.userId,
    scope: `intent:${meta.intentId}`,
    docName: `intent-draft-${meta.intentId}`,
  };
  expect((await access.lookup(target)).write).toBe(true);
  expect(
    (await access.lookup({ ...target, docName: `intent-draft-${meta.intentId}-unknown` })).read,
  ).toBe(false);
  await platform.execution.updateExecution({ executionId: meta.executionId, status: 'RUNNING' });
  expect((await access.lookup(target)).write).toBe(false);
  await expect(access.issueToken({ ...owner, expiresAt: 0 }, scope)).rejects.toMatchObject({
    statusCode: 401,
  });
  const outsider = await user('Other principal');
  const token = await access.issueToken(owner, scope);
  const collector = await localCollector(onTestFinished);
  const server = await start(collector.host('aidlc-yjs'));
  await expect(
    connectClient(server, target.docName, {
      user: 'Other principal',
      jwt: outsider.jwt,
      token: token.token,
    }),
  ).rejects.toThrow(/403/);
  await expect(
    connectClient(server, target.docName, { user: 'Expired', jwt: 'invalid', token: token.token }),
  ).rejects.toThrow(/401/);
  expect(server.metrics().RejectedConnections).toBe(2);
  await collector.shutdown();
  expect(collector.operations('yjs.authenticate')).toEqual({ denied: 2 });
});

it('collaborates on the real artifact content field, persists its canonical save and fences active or replaced documents', async () => {
  const owner = await user('Artifact owner'),
    member = await user('Artifact collaborator');
  const projectId = randomUUID();
  await platform.knowledge.createProject({
    projectId,
    name: 'Artifact collaboration',
    settings: { kind: 'v2' },
  });
  await platform.membership.change({
    spaceId: projectId,
    userId: owner.userId,
    actorId: owner.userId,
    role: 'owner',
    action: 'space-created',
  });
  await platform.membership.change({
    spaceId: projectId,
    userId: member.userId,
    actorId: owner.userId,
    role: 'member',
    action: 'member-added',
  });
  await platform.membership.setStageRoleOverride({
    spaceId: projectId,
    actorId: owner.userId,
    override: false,
  });
  const meta = await platform.execution.createBusinessDraft({
    projectId,
    userId: owner.userId,
    input: { draftOnly: true, title: 'Artifact edit' },
  });
  const scope = { projectId, intentId: meta.intentId };
  await platform.knowledge.ensureIntent(scope);
  const artifact = await platform.knowledge.createArtifact(scope, {
    id: 'shared-plan',
    artifactType: 'plan',
    content: '# Initial\n',
    provenance: { stageInstanceId: 'planning' },
  });
  const document = `intent-artifact-${meta.intentId}-${artifact.id}-epoch-${artifact.collaborationEpoch}`;
  const target = { sub: owner.userId, scope: `intent:${meta.intentId}`, docName: document };
  expect((await access.lookup(target)).write).toBe(true);
  const server = await start();
  const a = await join(server, document, owner, scope);
  const b = await join(server, document, member, scope);
  a.doc.getText('content').insert(0, artifact.content);
  await expect.poll(() => b.doc.getText('content').toString()).toBe(artifact.content);
  b.doc.getText('content').insert(b.doc.getText('content').length, 'Collaborator contribution.\n');
  await expect
    .poll(() => a.doc.getText('content').toString())
    .toContain('Collaborator contribution.');
  await a.flush();
  const agreed = a.doc.getText('content').toString();
  await platform.knowledge.editArtifact(scope, {
    artifactId: artifact.logicalKey,
    actor: owner,
    content: agreed,
    ifEditRevision: null,
    collaborationEpoch: artifact.collaborationEpoch,
  });
  expect(
    (await platform.knowledge.getArtifactContent(scope, { artifactId: artifact.logicalKey }))
      .content,
  ).toBe(agreed);
  a.close();
  b.close();
  await server.close();
  const restarted = await start();
  const restored = await join(restarted, document, owner, scope);
  expect(restored.doc.getText('content').toString()).toBe(agreed);
  await platform.execution.updateExecution({ executionId: meta.intentId, status: 'RUNNING' });
  expect((await access.lookup(target)).write).toBe(false);
  const observer = await join(restarted, document, member, scope);
  restored.doc.getText('content').insert(0, 'Denied active-run edit. ');
  await restored.sync();
  expect(observer.doc.getText('content').toString()).toBe(agreed);
  const replacement = await platform.knowledge.createArtifact(scope, {
    id: artifact.id,
    artifactType: 'plan',
    content: '# Replaced by worker\n',
    provenance: { stageInstanceId: 'planning' },
  });
  expect(replacement.collaborationEpoch).not.toBe(artifact.collaborationEpoch);
  expect((await access.lookup(target)).read).toBe(false);
});
