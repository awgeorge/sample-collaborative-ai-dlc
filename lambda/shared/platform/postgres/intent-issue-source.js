import { isDeepStrictEqual } from 'node:util';
import { PlatformError, conditionalFailure } from '../contracts.js';
import { requireGitHubBinding } from '../intent-github.js';
import { requireSpaceAccess } from './access.js';
import { transaction } from './database.js';
import { assertDraftRevision } from './intent-drafts.js';

const key = 'INTENT_ISSUE';

async function project(db, id) {
  const { rows } = await db.query(
    'SELECT data FROM knowledge_projects WHERE project_id=$1 FOR SHARE',
    [id],
  );
  if (rows[0]?.data?.kind !== 'v2') throw conditionalFailure();
  return rows[0].data;
}

// The public source contains only the back-link. Keep the verified GitHub
// node and installation identity off execution metadata and worker inputs.
export function createIssueSource({ pool, intentLaunch, lock, read, put }) {
  const issues = intentLaunch?.issues;
  async function prepare({ projectId, intentId, userId, input }) {
    if (input.source == null) return input.source;
    if (!issues)
      throw new PlatformError('TRACKER_SOURCE_UNAVAILABLE', 'GitHub Issues is not enabled', 501);
    const before = await transaction(pool, async (db) => {
      await requireSpaceAccess(db, projectId, userId, 'write');
      const current = await project(db, projectId);
      if (intentId) {
        const draft = await lock(db, intentId);
        if (draft.projectId !== projectId || draft.status !== 'DRAFT') throw conditionalFailure();
        assertDraftRevision(draft, input.ifDraftRevision);
      }
      return current;
    });
    return issues.pin(before, input.source);
  }

  async function save(db, meta, pin) {
    if (pin === undefined) return;
    if (pin === null) {
      await db.query('DELETE FROM process_records WHERE execution_id=$1 AND record_key=$2', [
        meta.executionId,
        key,
      ]);
      return;
    }
    const current = await project(db, meta.projectId);
    if (!issues.trackers(current).some((t) => t.id === pin.source.bindingId))
      throw conditionalFailure();
    await put(db, { executionId: meta.executionId, sk: key, ...pin });
  }

  async function capture(db, meta, plan) {
    if (!meta.source) return;
    const saved = await read(meta.executionId, key, db);
    if (!issues || !saved || !isDeepStrictEqual(meta.source, saved.source))
      throw conditionalFailure('Reimport the GitHub issue before starting');
    const { binding } = saved.hostedIssue;
    requireGitHubBinding(intentLaunch.github, meta.projectId, binding, true);
    if (
      !plan.github?.some((b) => b.repositoryId === binding.repositoryId && b.repo === binding.repo)
    )
      throw conditionalFailure('The issue repository is outside the pinned plan');
    plan.githubIssue = saved.hostedIssue;
  }

  async function source(db, meta) {
    const saved = await read(meta.executionId, key, db);
    const current = await project(db, meta.projectId);
    if (
      !saved ||
      !isDeepStrictEqual(meta.source, saved.source) ||
      !issues.trackers(current).some((t) => t.id === saved.source.bindingId)
    )
      throw conditionalFailure('Reimport the GitHub issue');
    requireGitHubBinding(intentLaunch.github, meta.projectId, saved.hostedIssue.binding, true);
    return { project: current, pin: saved.hostedIssue };
  }
  return { prepare, save, capture, source };
}
