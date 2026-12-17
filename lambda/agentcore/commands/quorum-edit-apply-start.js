import { runCredentialJob } from '../credential-session.js';
// quorum-edit-apply-start — apply an APPROVED Quorum edit plan (async
// accept-then-background-job, the run-stage-start pattern).
//
// The orchestrator dispatches this after the human approved the plan. The
// background job is DETERMINISTIC control around bounded one-shot rewrites —
// enforcement by construction: only the target document and the approved plan
// items are ever written; the model produces text, never chooses targets.
//
//   1. rewrite the TARGET document per the human's change description
//      (one-shot → full updated markdown) and write it with server-stamped
//      `quorum` edit provenance (shared/artifact-edit.js);
//   2. mark the target's transitive downstream closure stale (drift truth
//      first — anything the plan does not rehabilitate STAYS marked);
//   3. per approved plan item: `update` → one-shot rewrite + provenance
//      (clears its stale marker); `verify-unaffected` → verification stamp
//      (clears its stale marker, keeps the rationale as the note). A failed
//      rewrite leaves the artifact stale and is reported, never retried
//      silently;
//   4. re-derive the graph projection for every rewritten document;
//   5. complete the durable callback with the outcome.

import { Logger } from '@aws-lambda-powertools/logger';
import { closeEngineGraph, engineGraphOpener } from '../engine-graph.js';
import {
  buildTargetRewritePrompt,
  buildDownstreamRewritePrompt,
} from '../../shared/quorum-edit-prompts.js';
export { buildTargetRewritePrompt, buildDownstreamRewritePrompt };
import { runOneShotPrompt, oneShotUsage } from '../cli/one-shot.js';
import { quorumCliModels } from '../model-resolver.js';
import {
  REWRITE_DOC_LIMIT,
  stripMarkdownFence,
  checkRewriteStructure,
  fetchArtifactForEdit,
  fetchClosureForEdit,
  applyQuorumEdit,
  markClosureStale,
  verifyUnaffected,
  makeProgressEmitter,
} from './quorum-edit-shared.js';

const logger = new Logger({
  persistentKeys: { component: 'agentcore', module: 'quorum-edit-apply-start' },
});

const REWRITE_ONE_SHOT_TIMEOUT_MS = 300_000;

const jobKey = (p) => `${p.executionId}:qedit-apply:${p.editId}`;

const rewriteFailure = (rewrite, fallbackReason) => ({
  reason: rewrite.reason ?? fallbackReason,
  ...(rewrite.detail ? { detail: rewrite.detail } : {}),
});

export const createQuorumEditApplyStart = ({
  openGraph,
  openEngineGraph,
  store,
  broadcast = async () => {},
  availableClis = [],
  oneShot = runOneShotPrompt,
  deriveArtifacts = null,
  // Graph collaborators — injectable so the suite exercises the job without a
  // gremlin server (same seam style as derive-artifacts' createWriter).
  fetchArtifact = fetchArtifactForEdit,
  fetchClosure = fetchClosureForEdit,
  applyEdit = applyQuorumEdit,
  verify = verifyUnaffected,
  markStale = markClosureStale,
  sendCallbackSuccess,
  sendCallbackHeartbeat = async () => {},
  env = process.env,
  heartbeatIntervalMs = 60_000,
  busy = null,
  activeJobs = new Map(),
  log = (...args) => logger.error(...args), // TODO: remove this (only used in tests)
}) => {
  const start = async (payload = {}) => {
    const {
      projectId,
      intentId,
      executionId,
      editId,
      artifactId,
      changeDescription = '',
      approvedArtifactIds = [],
      enrichment = 'off',
      requestedCli = null,
      cliModels = null,
      tierModels = null,
      callbackId,
    } = payload;
    if (!callbackId) return { ok: false, reason: 'missing_callback_id' };
    if (!projectId || !intentId || !executionId || !editId || !artifactId) {
      return { ok: false, reason: 'missing_quorum_edit_identity' };
    }
    const key = jobKey(payload);
    const inFlight = activeJobs.get(key);
    if (inFlight) {
      if (inFlight.callbackId === callbackId) {
        return { ok: true, accepted: true, alreadyRunning: true, editId, callbackId };
      }
      return { ok: false, reason: 'job_already_running', detail: key };
    }
    activeJobs.set(key, { startedAt: Date.now(), callbackId });
    busy?.enter();

    const job = runCredentialJob(async () => {
      let heartbeatTimer = null;
      let graph;
      let result;
      try {
        heartbeatTimer = setInterval(async () => {
          const sent = await sendCallbackHeartbeat(callbackId).catch(() => null);
          if (!sent?.isPermanent) return;
          clearInterval(heartbeatTimer);
          log(`apply callback rejected for good for ${key}; heartbeat stopped, job continues`);
        }, heartbeatIntervalMs);
        heartbeatTimer.unref?.();

        const progress = makeProgressEmitter({
          store,
          broadcast,
          executionId,
          intentId,
          projectId,
          editId,
        });
        // Quorum-effective map: quorum row > flat selection > fallback.
        const cliArgs = {
          requestedCli,
          cliModels: quorumCliModels({ cliModels, tierModels }),
          availableClis,
          env,
        };
        const recordSpend = async (out) => {
          if (!out?.metrics) return;
          await store
            ?.recordMetric?.({
              executionId,
              stageInstanceId: `qedit-${editId}`,
              ...oneShotUsage(out, 'quorumEditCalls'),
            })
            .catch(() => {});
        };

        // Guarded rewrite: run the one-shot, then verify the answer did not
        // destroy the machine-parsed structure (checkRewriteStructure — the
        // 2026-07-09 lost-derived-items incident). One corrective retry with
        // the guard's findings; a second failure REFUSES the rewrite so the
        // artifact keeps its intact content (and its stale marker) instead of
        // being overwritten with structural damage.
        const guardedRewrite = async ({ artifact, buildPrompt }) => {
          let structureFeedback = null;
          for (let attempt = 1; attempt <= 2; attempt += 1) {
            const out = await oneShot({
              prompt: buildPrompt(structureFeedback),
              timeoutMs: REWRITE_ONE_SHOT_TIMEOUT_MS,
              ...cliArgs,
            });
            await recordSpend(out);
            const content = out.ok ? stripMarkdownFence(out.text) : '';
            if (!content) return { ok: false, reason: out.reason ?? 'rewrite_failed' };
            const check = checkRewriteStructure({
              artifactType: artifact.artifact_type,
              artifactId: artifact.id,
              before: artifact.content ?? '',
              after: content,
            });
            if (check.ok) return { ok: true, content };
            structureFeedback = check.problems.join('; ');
            log(
              `structure guard rejected rewrite of ${artifact.id} (attempt ${attempt}): ${structureFeedback}`,
            );
            await progress(
              `Rewrite of "${artifact.title || artifact.id}" rejected (${structureFeedback})${attempt === 1 ? ' — retrying with a corrective reminder…' : '.'}`,
            );
          }
          return { ok: false, reason: 'structure_lost', detail: structureFeedback };
        };

        const applyPlanItem = async ({ item, upstream, updated, verified, failed }) => {
          const row = await fetchArtifact(graph, intentId, item.artifactId);
          if (!row) {
            failed.push({ artifactId: item.artifactId, reason: 'artifact_not_found' });
            return;
          }
          if (item.action === 'update') {
            if (String(row.content ?? '').length > REWRITE_DOC_LIMIT) {
              failed.push({ artifactId: item.artifactId, reason: 'content_too_large' });
              return;
            }
            await progress(`Updating "${row.title || item.artifactId}"…`);
            const rewrite = await guardedRewrite({
              artifact: row,
              buildPrompt: (structureFeedback) =>
                buildDownstreamRewritePrompt({
                  artifact: row,
                  upstream,
                  changeDescription,
                  item,
                  structureFeedback,
                }),
            });
            if (!rewrite.ok) {
              // Left stale on purpose — the badge stays honest, and the
              // intact original content is never overwritten.
              failed.push({
                artifactId: item.artifactId,
                ...rewriteFailure(rewrite, 'rewrite_failed'),
              });
              return;
            }
            const content = rewrite.content;
            await applyEdit({
              graph,
              intentId,
              artifactId: item.artifactId,
              editId,
              content,
            });
            await store
              ?.appendEvent?.({
                executionId,
                type: 'v2.artifact.edited',
                actor: 'quorum',
                summary: `Quorum updated "${row.title || item.artifactId}" to follow the upstream edit`,
              })
              .catch(() => {});
            updated.push(item.artifactId);
          } else {
            // verify-unaffected: reviewed, still valid — clear the marker
            // and keep Quorum's rationale as the note.
            await verify({
              graph,
              intentId,
              artifactId: item.artifactId,
              note: item.rationale ?? '',
            });
            verified.push(item.artifactId);
          }
        };

        const applyApprovedPlan = async () => {
          const edit = await store?.getQuorumEdit?.(executionId, editId);
          const planItems = edit?.plan?.items ?? [];
          const approvedSet = new Set(approvedArtifactIds);
          const target = await fetchArtifact(graph, intentId, artifactId);

          if (!target) return { ok: false, reason: 'artifact_not_found' };
          if (String(target.content ?? '').length > REWRITE_DOC_LIMIT) {
            return { ok: false, reason: 'content_too_large' };
          }
          // 1. Rewrite the target document.
          await progress(`Rewriting "${target.title || artifactId}" per the requested change…`);
          const targetRewrite = await guardedRewrite({
            artifact: target,
            buildPrompt: (structureFeedback) =>
              buildTargetRewritePrompt({
                artifact: target,
                changeDescription,
                structureFeedback,
              }),
          });
          if (!targetRewrite.ok) {
            return { ok: false, ...rewriteFailure(targetRewrite, 'target_rewrite_failed') };
          }
          const targetContent = targetRewrite.content;
          await applyEdit({ graph, intentId, artifactId, editId, content: targetContent });
          await store
            ?.appendEvent?.({
              executionId,
              type: 'v2.artifact.edited',
              actor: 'quorum',
              summary: `Quorum updated "${target.title || artifactId}" per the approved edit`,
            })
            .catch(() => {});
          await progress('Target document updated. Marking downstream artifacts…');

          // 2. Drift truth first: the WHOLE closure is stale until the
          // plan rehabilitates each member (update/verify below).
          const closure = await fetchClosure({ graph, intentId, artifactId });
          await markStale({
            graph,
            intentId,
            sourceArtifactId: artifactId,
            artifactIds: closure.map((d) => d.id),
            editId,
          });

          // 3. Approved plan items. Only sanitized plan items can be
          // approved (the decision endpoint intersects with the plan), and
          // only approved ids are touched here.
          const updated = [];
          const verified = [];
          const failed = [];
          const updatedTarget = { ...target, content: targetContent };
          for (const item of planItems) {
            if (!approvedSet.has(item.artifactId)) continue;
            await applyPlanItem({ item, upstream: updatedTarget, updated, verified, failed });
          }

          // 4. Re-derive the projection for every rewritten document.
          const rewrittenTypes = [
            ...new Set(
              [
                target.artifact_type,
                ...planItems
                  .filter((i) => updated.includes(i.artifactId))
                  .map((i) => i.artifactType),
              ].filter(Boolean),
            ),
          ];
          if (deriveArtifacts && rewrittenTypes.length) {
            await progress('Re-deriving the graph projection for the updated documents…');
            try {
              await deriveArtifacts({
                projectId,
                intentId,
                executionId,
                artifactTypes: rewrittenTypes,
                enrichment,
                requestedCli,
                cliModels,
                tierModels,
              });
            } catch (err) {
              log(`derive after apply failed (${key}):`, err?.message ?? err);
            }
          }

          await progress(
            `Done: target updated, ${updated.length} downstream artifact(s) updated, ${verified.length} verified unaffected${failed.length ? `, ${failed.length} left stale (failed)` : ''}.`,
          );
          return {
            ok: true,
            updatedArtifactIds: updated,
            verifiedArtifactIds: verified,
            failedArtifactIds: failed.map((f) => f.artifactId),
            failures: failed,
          };
        };

        try {
          graph = await engineGraphOpener({ openEngineGraph, openGraph })({
            projectId,
            intentId,
            executionId,
          });
          result = await applyApprovedPlan();
        } catch (err) {
          log(`apply job crashed (${key}):`, err?.message ?? err);
          result = { ok: false, reason: 'apply_job_crashed', detail: err?.message ?? String(err) };
        }

        const sent = await sendCallbackSuccess(callbackId, result);
        if (!sent?.delivered) {
          log(`FAILED to deliver apply callback for ${key}:`, sent?.error);
        }
        return result;
      } finally {
        if (heartbeatTimer) clearInterval(heartbeatTimer);
        await closeEngineGraph(graph);
        activeJobs.delete(key);
        busy?.leave();
      }
    });
    job.catch((err) => log(`apply job promise rejected unexpectedly (${key}):`, err?.message));

    return { ok: true, accepted: true, editId, callbackId, jobKey: key };
  };
  start.activeJobs = activeJobs;
  return start;
};
