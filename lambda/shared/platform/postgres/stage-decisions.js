import { evaluateStageAccess } from '../../stage-access.js';
import { isNativeExecution } from '../../v2-process-keys.js';
import { sectionGateRoleAccess, sectionGateStageIds } from '../../stage-responsibilities.js';
import { buildExecutionPlan } from '../../v2-execution-plan.js';
import { planProjectionOptions } from '../../intent-projection.js';
import { loadPinnedLibrary } from '../authorization.js';
import { PlatformError, requireIdentifier } from '../contracts.js';
import { requireSpaceAccess } from './access.js';

// Lock the policy, membership and user before locking the execution. The
// decision and any later business-role checks stay in the same transaction.
export async function lockReviewer(db, projectId, userId) {
  requireIdentifier(projectId, 'projectId');
  const { rows } = await db.query(
    'SELECT stage_role_override FROM membership_scopes WHERE space_id=$1 FOR SHARE',
    [projectId],
  );
  const member = await requireSpaceAccess(db, projectId, userId, 'write');
  return { userId, member, enforce: rows[0]?.stage_role_override !== false };
}

export const forbidden = () =>
  new PlatformError('STAGE_PERMISSION_DENIED', 'You do not have permission for this decision', 403);

export async function requireStageAccess(
  db,
  { library, roles },
  { meta, member, enforce, userId },
  instances,
  sectionGate,
  action = 'decide',
) {
  if (!enforce || isNativeExecution(meta)) return;
  const role = member.membershipRole;
  if (sectionGate && sectionGateRoleAccess(role) === true) return;
  const resolved = await loadPinnedLibrary(library, meta);
  let stageIds;
  if (sectionGate) {
    const plan = buildExecutionPlan({ ...resolved, ...planProjectionOptions(meta, {}) });
    if (!plan.valid) throw forbidden();
    const { rows } = await db.query(
      "SELECT data FROM process_records WHERE execution_id=$1 AND record_key='UNITPLAN'",
      [meta.executionId],
    );
    if (!rows.length) throw forbidden();
    stageIds = sectionGateStageIds(sectionGate, plan.plan.stages, rows[0].data);
  } else {
    const keys = instances.map((id) => (id ? 'STAGE#' + id : null));
    const { rows } = await db.query(
      "SELECT record_key,data->>'stageId' AS stage_id FROM process_records WHERE execution_id=$1 AND record_key=ANY($2::text[])",
      [meta.executionId, keys],
    );
    const byKey = new Map(rows.map((row) => [row.record_key, row.stage_id]));
    stageIds = keys.map((key) => byKey.get(key));
  }
  return requireWorkflowAccess(
    db,
    roles,
    { meta, userId, member },
    resolved.workflow,
    stageIds,
    action,
  );
}

export async function requireWorkflowAccess(
  db,
  roles,
  { meta, userId, member },
  workflow,
  stageIds,
  action = 'decide',
) {
  const role = member.membershipRole;
  const allowed = await evaluateStageAccess({
    workflow,
    stageIds,
    userId,
    role,
    action,
    loadMembers: async () => {
      if (!roles)
        throw new PlatformError(
          'ROLE_MAPPING_REQUIRED',
          'Explicit business-role mappings are required',
          503,
        );
      return roles.members(meta.projectId, { db, lock: true });
    },
  });
  if (!allowed) throw forbidden();
}
