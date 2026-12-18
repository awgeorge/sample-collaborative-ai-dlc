import { isDeepStrictEqual } from 'node:util';
import { loadPinnedLibrary } from '../authorization.js';
import { conditionalFailure, PlatformError, requireFields } from '../contracts.js';
import { intentRunVersion, intentScope } from '../intent-workflow.js';
import { transaction } from './database.js';
import { checkEditWindow } from './quorum-state.js';
import { lockReviewer, requireWorkflowDecision } from './stage-decisions.js';

// Resolve the run from locked state. The version only fences stale requests.
// The caller never selects a controller route, credential or callback.
export function createIntentLifecycle({ pool, roles, library, intentLaunch, lock, read, abort }) {
  function withRun({ projectId, intentId, userId, input }, change) {
    return transaction(pool, async (db) => {
      const reviewer = await lockReviewer(db, projectId, userId);
      const meta = await lock(db, intentId);
      if (
        meta.projectId !== projectId ||
        meta.intentId !== intentId ||
        meta.executionId !== intentId
      )
        throw new PlatformError('INTENT_NOT_FOUND', 'Intent not found in this space', 404);
      if (
        !meta.orchestratorRunId ||
        !meta.methodologyRelease ||
        meta.methodologyReleaseTest ||
        meta.agentCli !== 'copilot' ||
        meta.intentRoute !== intentLaunch.route ||
        meta.intentOAuthClientId !== intentLaunch.oauthClientId ||
        input.ifRunVersion !== intentRunVersion(meta)
      )
        throw conditionalFailure('The hosted run changed. Reload this intent.');
      const scope = intentScope({
        projectId,
        intentId,
        orchestratorRunId: meta.orchestratorRunId,
        route: intentLaunch.route,
      });
      const run = await read(intentId, 'INTENT#' + scope.orchestratorRunId, db);
      if (!isDeepStrictEqual(run?.scope, scope) || !run.copilot || !run.plan?.stages[run.index])
        throw conditionalFailure();
      const stage = run.plan.stages[run.index];
      const decide = async (stageIds) => {
        if (!reviewer.enforce || reviewer.member.membershipRole === 'owner') return;
        const { workflow } = await loadPinnedLibrary(library, meta);
        await requireWorkflowDecision(db, roles, { meta, ...reviewer }, workflow, stageIds);
      };
      await checkEditWindow(db, meta);
      return change({ db, meta, run, stage, actor: userId, decide });
    });
  }

  function cancel(request) {
    requireFields(request.input, ['ifRunVersion']);
    return withRun(request, async (context) => {
      const { meta, run, stage, decide } = context;
      if (meta.status === 'CANCELLED') return meta;
      if (!['CREATED', 'WAITING', 'FAILED'].includes(meta.status))
        throw conditionalFailure('Wait for the current stage to park or finish');
      const target =
        meta.status === 'CREATED'
          ? (run.plan.stages.slice(run.index).find((s) => !s.permissions?.automatic) ?? stage)
          : stage;
      await decide([target.stageId]);
      return abort(context, 'CANCELLED');
    });
  }

  return Object.freeze({ cancel });
}
