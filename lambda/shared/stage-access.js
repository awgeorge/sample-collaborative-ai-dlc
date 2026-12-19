import {
  permitsEveryStage,
  predatesStagePermissions,
  resolveStageResponsibilities,
} from './stage-responsibilities.js';

// What the stages of an intent say about who may act on them:
//   EVERY_WRITER  every Owner and Member of the space
//   NOBODY        nobody
//   otherwise     `{ members, permits }`: the members of the space with their
//                 roles, and whether a member with a space role may act
export const EVERY_WRITER = Symbol('every writer');
export const NOBODY = Symbol('nobody');

// Read membership and SSO roles only when a pinned workflow actually restricts
// the requested stages. Legacy/unmapped permissions retain their prior rules.
export async function resolveStageAccess({ workflow, stageIds, action, loadMembers }) {
  // A pre-responsibilities version has no role restrictions, including on
  // historical documents and gates that predate stage attribution.
  if (predatesStagePermissions(workflow)) return EVERY_WRITER;
  if (!stageIds.length) return NOBODY;
  const stages = [...new Set(stageIds)].map((id) =>
    workflow.placements.find((p) => p.stageId === id),
  );
  if (stages.some((stage) => !stage)) return NOBODY;
  const mapped = stages.filter((stage) => stage.permissions != null);
  if (!mapped.length) return EVERY_WRITER;
  const members = await loadMembers();
  const result = resolveStageResponsibilities({ workflow, members, stages: mapped });
  return {
    members,
    permits: (userId, membershipRole) =>
      permitsEveryStage(result.stages, userId, membershipRole, action),
  };
}

export async function evaluateStageAccess({ userId, role, ...request }) {
  const rule = await resolveStageAccess(request);
  if (rule === EVERY_WRITER) return true;
  if (rule === NOBODY) return false;
  return rule.permits(userId, role);
}
