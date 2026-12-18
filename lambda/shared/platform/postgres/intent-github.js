import { isDeepStrictEqual } from 'node:util';
import { buildEventRow } from '../../v2-process-keys.js';
import { conditionalFailure, membershipAccessGeneration } from '../contracts.js';
import { intentGitBranch, UnsupportedGitHubSnapshot } from '../intent-github.js';
import { intentKey } from '../intent-workflow.js';
import { requireIntentAccess } from './access.js';
import { checkEditWindow } from './quorum-state.js';
import { stageFor } from './intent-cursor.js';

const running = { state: 'RUNNING' };
const waiting = { state: 'WAITING' };

export async function beginGitPublication({ db, run }, checkpoint, put, clock) {
  if (!run.workerProfile || !checkpoint?.ref) throw conditionalFailure('Missing sealed workspace');
  if (!run.github.pending) {
    run.github.pending = { checkpoint, date: clock(), prepared: [], published: 0 };
    await put(db, run);
  }
  return running;
}

async function hasGitHubAccess({ db, meta, run }) {
  await checkEditWindow(db, meta);
  if (!run.copilot) return true;
  try {
    const { member } = await requireIntentAccess(db, meta, meta.startedBy, 'write');
    return membershipAccessGeneration(member) === run.copilot.accessGeneration;
  } catch (error) {
    if (error.code === 'SPACE_FORBIDDEN') return false;
    throw error;
  }
}

export async function authorizeGitHub(context) {
  if (!(await hasGitHubAccess(context))) throw conditionalFailure();
}

// Each activity advances a single durable boundary. Plan every commit before
// moving the first ref. Reconcile only the outstanding repo after a lost
// acknowledgement and re-read the entire set before unblocking dependents.
export function createGitProgress({ current, read, put, saveMeta, ids, clock, advance, sections }) {
  function failed(context, reason) {
    const { section } = context.run;
    const cursor = section?.lanes.find((lane) => lane.slug === section.merging?.unitSlug);
    return sections.failed({ ...context, cursor }, reason);
  }

  const revoked = (context) =>
    failed(context, 'The starter no longer has the original GitHub publication authority');

  async function inspect(context) {
    const { run } = context;
    if (!(await hasGitHubAccess(context))) return revoked(context);
    const { scope, github, plan, section } = run;
    const { pins, seed, pending, heads, initial } = github;
    const bindings = plan.github;
    const task = { scope, bindings };
    if (!pins) return { git: { ...task, kind: 'pin' }, github };
    if (!seed)
      return {
        git: { ...task, kind: 'checkout', pins, key: intentKey(scope, 'checkout') },
        github,
      };
    const { prepared, published, checkpoint, date } = pending;
    const key = checkpoint.dispatchId;
    if (prepared.length < bindings.length) {
      const i = prepared.length;
      const merge = section?.merging;
      const branch = intentGitBranch(scope);
      return {
        git: {
          ...task,
          kind: 'prepare',
          binding: bindings[i],
          multi: bindings.length > 1,
          key,
          date,
          branch,
          seed,
          checkpoint,
          pin: pins[i],
          prior: heads?.[i],
          initial: initial?.[i],
          ...(merge && {
            lane: {
              checkpoint: merge.lane,
              base: merge.base.github[i],
              branch:
                branch +
                '--s' +
                merge.sectionIndex +
                '-unit-' +
                merge.unitSlug.slice(0, 40) +
                '-' +
                key.slice(0, 24),
            },
          }),
        },
        github,
      };
    }
    return {
      git:
        published < bindings.length
          ? { ...task, kind: 'publish', binding: bindings[published], result: prepared[published] }
          : { ...task, kind: 'verify', prepared },
      github,
    };
  }

  async function event({ db, meta, run }, type, summary, detail) {
    await put(
      db,
      buildEventRow({
        executionId: meta.executionId,
        eventId: ids(),
        now: clock(),
        type,
        summary,
        actor: 'orchestrator',
        detail,
        stageInstanceId: run.section ? null : run.plan.stages[run.index].stageInstanceId,
        sectionIndex: run.section?.index,
        unitSlug: run.section?.merging?.unitSlug,
      }),
      true,
    );
  }

  async function execute({ git, github }, dispatch) {
    let result;
    try {
      if (!dispatch.repository) throw conditionalFailure('GitHub integration is unavailable');
      result = await dispatch.repository(git, async () => {
        // The token exchange and ref read may race revocation or a retry.
        // A superseded controller must never issue a fresh branch mutation.
        const allowed = await current(git.scope, async (context) => {
          if (!isDeepStrictEqual(context.run.github, github)) return false;
          await authorizeGitHub(context);
          return true;
        });
        if (allowed !== true) throw conditionalFailure();
      });
      if (
        (git.kind === 'publish' && result !== git.result.sha) ||
        (git.kind === 'verify' &&
          !isDeepStrictEqual(
            result,
            git.prepared.map((p) => p.sha),
          ))
      )
        throw conditionalFailure();
    } catch (error) {
      // Never store provider bodies or exception text in the workflow.
      return current(git.scope, async (context) => {
        const { db, run, meta } = context;
        if (!isDeepStrictEqual(run.github, github)) return running;
        if (!(await hasGitHubAccess(context))) return revoked(context);
        if (
          error instanceof UnsupportedGitHubSnapshot &&
          ['checkout', 'prepare'].includes(git.kind)
        ) {
          return failed(
            context,
            git.kind === 'checkout'
              ? 'The pinned GitHub source cannot be safely checkpointed'
              : 'The GitHub changes include a protected workflow or unsupported file',
          );
        }
        let canCancel = true;
        for (const lane of run.section?.lanes ?? []) {
          if (lane.state !== 'RUNNING') continue;
          const row = await read(
            meta.executionId,
            'STAGE#' + stageFor(run, lane).stageInstanceId,
            db,
          );
          if (!row?.callbackClosed || row.stageCallbackId !== lane.callback) canCancel = false;
        }
        const recovery = {
          operation: git.kind,
          ...(git.binding && { repo: git.binding.repo }),
          confirmed: github.pending?.published ?? 0,
          total: git.bindings.length,
          canCancel,
        };
        if (!isDeepStrictEqual(meta.hostedGitRecovery, recovery))
          await saveMeta(db, { ...meta, hostedGitRecovery: recovery });
        if (!github.blocked) {
          run.github.blocked = true;
          await put(db, run);
          await event(
            context,
            'v2.git.recovery_pending',
            'GitHub ' + git.kind + ' pending. Retrying from saved repository progress.',
            recovery,
          );
        }
        return waiting;
      });
    }
    return current(git.scope, async (context) => {
      const { db, run } = context;
      if (!isDeepStrictEqual(run.github, github)) return running;
      const state = run.github;
      if (!(await hasGitHubAccess(context))) {
        // A ref update can succeed just before revocation. Preserve the verified
        // acknowledgement without starting another operation or releasing dependents.
        if (git.kind === 'publish') {
          state.pending.published++;
          await put(db, run);
        }
        return revoked(context);
      }
      if (context.meta.hostedGitRecovery)
        context.meta = await saveMeta(db, { ...context.meta, hostedGitRecovery: null });
      delete state.blocked;
      const { pending } = state;
      if (git.kind === 'pin') {
        state.pins = result;
      } else if (git.kind === 'checkout') {
        state.seed = result;
        run.checkpoint = { ...result, github: state.pins };
      } else if (git.kind === 'prepare') {
        if (
          result.repo !== git.binding.repo ||
          result.branch !== git.branch ||
          result.expected !== (git.prior?.sha ?? null) ||
          (result.unit &&
            (result.unit.branch !== git.lane?.branch || !/^[0-9a-f]{40}$/.test(result.unit.sha))) ||
          !/^[0-9a-f]{40}$/.test(result.tree) ||
          !/^[0-9a-f]{40}$/.test(result.sha)
        )
          throw conditionalFailure();
        pending.prepared.push(result);
      } else if (git.kind === 'publish') {
        pending.published++;
      } else {
        const { prepared, checkpoint } = pending;
        const heads = prepared.map(({ repo, sha, tree }) => ({ repo, sha, tree }));
        const integrationResults = prepared.map((r) => ({
          ...r,
          merged: r.expected === r.sha ? 'up_to_date' : true,
        }));
        state.heads = heads;
        delete state.pending;
        const dispatchId = checkpoint.dispatchId;
        await put(
          db,
          {
            executionId: git.scope.intentId,
            sk: 'INTENT_GIT#' + dispatchId,
            orchestratorRunId: git.scope.orchestratorRunId,
            dispatchId,
            heads,
            integrationResults,
          },
          true,
        );
        await event(
          context,
          'v2.git.pushed',
          'Verified GitHub integration in ' + heads.length + ' repositories',
          { branch: intentGitBranch(run.scope), heads },
        );
        const joined = { ...checkpoint, github: heads };
        if (run.section)
          return sections.integrate(
            context,
            run.section.merging,
            { ok: true, checkpoint: joined, integrationResults },
            true,
          );
        run.checkpoint = joined;
        await put(db, run);
        return advance(context, true);
      }
      await put(db, run);
      return running;
    });
  }
  return { inspect, execute };
}
