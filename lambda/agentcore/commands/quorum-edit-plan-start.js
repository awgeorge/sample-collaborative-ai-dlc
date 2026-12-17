import { runCredentialJob } from '../credential-session.js';
// quorum-edit-plan-start — Quorum's impact analysis for a requested document
// edit (async accept-then-background-job, the run-stage-start pattern).
//
// The orchestrator dispatches this with a durable `callbackId`. The command
// accepts in milliseconds, then a background job:
//   1. loads the target artifact + its transitive downstream closure
//      (shared/artifact-edit.js — the same evidence the impact endpoint and
//      the simple-edit warning use),
//   2. runs ONE bounded one-shot CLI prompt (the Quorum persona, no tools —
//      the discussion-assist inference path) asking for a structured
//      per-artifact update plan,
//   3. sanitizes the plan against the ACTUAL closure (fabricated ids dropped,
//      skipped artifacts appended as explicitly-unassessed verify items),
//   4. persists the plan on the QEDIT row and completes the callback.
//
// EVERY termination completes the callback (success, failure, crash) — the
// orchestrator must never deadlock on a dead job; heartbeats distinguish
// "slow model" from "dead container".

import { Logger } from '@aws-lambda-powertools/logger';
import { closeEngineGraph, engineGraphOpener } from '../engine-graph.js';
import { runOneShotPrompt, extractJsonObject, oneShotUsage } from '../cli/one-shot.js';
import { buildPlanPrompt } from '../../shared/quorum-edit-prompts.js';
export { buildPlanPrompt };
import { quorumCliModels } from '../model-resolver.js';
import {
  sanitizePlan,
  fetchArtifactForEdit,
  fetchClosureForEdit,
  makeProgressEmitter,
} from './quorum-edit-shared.js';

const logger = new Logger({
  persistentKeys: { component: 'agentcore', module: 'quorum-edit-plan-start' },
});

const PLAN_ONE_SHOT_TIMEOUT_MS = 300_000;

const jobKey = (p) => `${p.executionId}:qedit-plan:${p.editId}`;

export const createQuorumEditPlanStart = ({
  openGraph,
  openEngineGraph,
  store,
  broadcast = async () => {},
  availableClis = [],
  oneShot = runOneShotPrompt,
  // Graph collaborators — injectable so the suite exercises the job without a
  // gremlin server (same seam style as derive-artifacts' createWriter).
  fetchClosure = fetchClosureForEdit,
  fetchArtifact = fetchArtifactForEdit,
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
      requestedByName = '',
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
          log(`plan callback rejected for good for ${key}; heartbeat stopped, job continues`);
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
        try {
          graph = await engineGraphOpener({ openEngineGraph, openGraph })({
            projectId,
            intentId,
            executionId,
          });
          const artifact = await fetchArtifact(graph, intentId, artifactId);
          if (!artifact) {
            result = { ok: false, reason: 'artifact_not_found' };
          } else {
            await progress(
              `Analyzing downstream impact of editing "${artifact.title || artifactId}"…`,
            );
            const closure = await fetchClosure({ graph, intentId, artifactId });
            // The plan prompt needs each downstream doc's content (bounded).
            const downstream = [];
            for (const d of closure) {
              const row = await fetchArtifact(graph, intentId, d.id);
              downstream.push({ ...d, content: row?.content ?? '' });
            }
            await progress(
              `Found ${downstream.length} downstream artifact(s) — asking Quorum for an update plan…`,
            );
            const prompt = buildPlanPrompt({
              artifact,
              changeDescription,
              downstream,
              requestedByName,
            });
            const out = await oneShot({
              prompt,
              requestedCli,
              // Quorum-effective map: quorum row > flat selection > fallback.
              cliModels: quorumCliModels({ cliModels, tierModels }),
              availableClis,
              env,
              timeoutMs: PLAN_ONE_SHOT_TIMEOUT_MS,
            });
            if (out.metrics) {
              await store
                ?.recordMetric?.({
                  executionId,
                  stageInstanceId: `qedit-${editId}`,
                  ...oneShotUsage(out, 'quorumEditCalls'),
                })
                .catch(() => {});
            }
            if (!out.ok) {
              result = { ok: false, reason: out.reason ?? 'plan_cli_failed' };
            } else {
              const parsed = extractJsonObject(out.text);
              if (!parsed) {
                result = { ok: false, reason: 'plan_unparseable' };
              } else {
                const plan = sanitizePlan({ parsed, downstream });
                // Persist the plan on the row too (fields-only patch — the
                // AWAITING_APPROVAL transition belongs to the orchestrator).
                await store
                  ?.updateQuorumEdit?.({ executionId, editId, fields: { plan } })
                  .catch(() => {});
                await progress(
                  `Plan ready: ${plan.items.filter((i) => i.action === 'update').length} artifact(s) to update, ${plan.items.filter((i) => i.action !== 'update').length} judged unaffected.`,
                );
                result = { ok: true, plan };
              }
            }
          }
        } catch (err) {
          log(`plan job crashed (${key}):`, err?.message ?? err);
          result = { ok: false, reason: 'plan_job_crashed', detail: err?.message ?? String(err) };
        }

        const sent = await sendCallbackSuccess(callbackId, result);
        if (!sent?.delivered) {
          log(`FAILED to deliver plan callback for ${key}:`, sent?.error);
        }
        return result;
      } finally {
        if (heartbeatTimer) clearInterval(heartbeatTimer);
        await closeEngineGraph(graph);
        activeJobs.delete(key);
        busy?.leave();
      }
    });
    job.catch((err) => log(`plan job promise rejected unexpectedly (${key}):`, err?.message));

    return { ok: true, accepted: true, editId, callbackId, jobKey: key };
  };
  start.activeJobs = activeJobs;
  return start;
};
