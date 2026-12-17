import { checkRewriteStructure, REWRITE_DOC_LIMIT } from '../../quorum-edit.js';
import { buildSteeringRow } from '../../v2-process-keys.js';
import { PlatformError, conditionalFailure, requireFields } from '../contracts.js';

const actor = { userId: 'quorum', displayName: 'Quorum' };

// The controller supplies candidate content only. Which documents may be
// changed, verified or left stale comes entirely from the persisted decision.
export async function applyQuorumDocuments(
  db,
  scope,
  edit,
  targets,
  { now, ids, load, writeRevision, markStale, verifyHead, appendProcess, changed },
) {
  const approved = new Set(edit.approvedArtifactIds);
  const plan = new Map(edit.plan.items.map((item) => [item.artifactId, item]));
  const candidates = new Map();
  for (const row of scope.rewrites) {
    requireFields(row, ['artifactId', 'content']);
    const { artifactId, content } = row;
    if (
      candidates.has(artifactId) ||
      typeof content !== 'string' ||
      (artifactId !== edit.artifactId &&
        (!approved.has(artifactId) || plan.get(artifactId)?.action !== 'update'))
    )
      throw conditionalFailure('Rewrite was not authorized by the approved plan');
    candidates.set(artifactId, content);
  }
  const rewrite = async (id) => {
    const head = targets.get(id);
    const content = candidates.get(id);
    if (!content?.trim()) return 'missing_rewrite';
    const before = await load(db, scope, head.artifact_id);
    if (before.content.length > REWRITE_DOC_LIMIT) return 'content_too_large';
    if (
      !checkRewriteStructure({
        artifactId: id,
        artifactType: before.artifactType,
        before: before.content,
        after: content,
      }).ok
    )
      return 'structure_changed';
    await writeRevision(db, scope, head, before, { content, actor, now, editId: edit.editId });
    await changed(
      db,
      scope,
      actor,
      'v2.artifact.edited',
      `Quorum updated "${before.title || id}"`,
      now,
    );
    return null;
  };
  const failure = await rewrite(edit.artifactId);
  if (failure)
    throw new PlatformError('INVALID_QUORUM_REWRITE', 'Source rewrite refused: ' + failure, 409);
  const updatedArtifactIds = [],
    verifiedArtifactIds = [],
    failedArtifactIds = [];
  for (const [id, item] of plan) {
    const head = targets.get(id);
    if (approved.has(id)) {
      if (item.action === 'verify-unaffected') {
        await verifyHead(db, scope, head, actor, item.rationale, now);
        verifiedArtifactIds.push(id);
        continue;
      }
      const reason = await rewrite(id);
      if (!reason) {
        updatedArtifactIds.push(id);
        continue;
      }
      failedArtifactIds.push({ artifactId: id, reason });
    }
    await markStale(db, scope, head, now, `edit:${edit.artifactId}:${edit.editId}`);
  }
  if (edit.intentStatus === 'WAITING') {
    const references = [edit.artifactId, ...updatedArtifactIds].join(', ');
    await appendProcess(
      db,
      buildSteeringRow({
        executionId: scope.intentId,
        steerId: ids(),
        kind: 'artifact-edit',
        now,
        message: `Quorum applied an approved edit while this run was parked. Re-read the changed documents with get_artifact before continuing: ${references}.`,
        createdBy: edit.requestedBy,
        createdByName: edit.requestedByName,
      }),
    );
  }
  return { updatedArtifactIds, verifiedArtifactIds, failedArtifactIds };
}
