import { createHash } from 'node:crypto';
import { extractJsonObject } from '../extract-json-object.js';
import { quorumCliModels } from '../quorum-models.js';
import {
  buildPlanPrompt,
  buildTargetRewritePrompt,
  buildDownstreamRewritePrompt,
  generateQuorumRewrite,
} from '../quorum-edit-prompts.js';
import { requireFields, requireIdentifier } from './contracts.js';

async function generateCandidates({ artifact, changeDescription, updates }, generate) {
  const rewrite = (doc, buildPrompt) =>
    doc.content === null
      ? { ok: false }
      : generateQuorumRewrite({
          artifact: doc,
          buildPrompt,
          generate: (prompt, attempt) => generate(prompt, doc.id, attempt),
        });
  const source = await rewrite(artifact, (structureFeedback) =>
    buildTargetRewritePrompt({ artifact, changeDescription, structureFeedback }),
  );
  if (!source.ok) return null;
  const upstream = { ...artifact, content: source.content };
  const rewrites = [{ artifactId: artifact.id, content: source.content }];
  for (const { item, artifact: target } of updates) {
    const result = await rewrite(target, (structureFeedback) =>
      buildDownstreamRewritePrompt({
        artifact: target,
        upstream,
        changeDescription,
        item,
        structureFeedback,
      }),
    );
    // The apply transaction keeps unsuccessful downstream documents stale.
    if (result.ok) rewrites.push({ artifactId: target.id, content: result.content });
  }
  return rewrites;
}

// A host invokes this handler for Quorum messages only. No model or workflow
// service is selected by default. Thrown transport failures remain retryable.
// The injected dispatcher must deduplicate each key across process restarts.
export function createQuorumSignalHandler({ activities, oneShot }) {
  if (typeof oneShot !== 'function') throw new TypeError('A Quorum dispatcher is required');
  const inFlight = new Map();
  const run = async (scope, phase) => {
    const current = async () => (await activities.checkQuorumDeadline(scope)).state === phase;
    if (!(await current())) return { accepted: true };
    const work = await activities.readQuorumWork({ ...scope, phase });
    // A rejected decision or a replay of an already completed phase.
    if (!work) return { accepted: true };
    let active = true;
    const generate = async (prompt, artifactId, attempt) => {
      if (!active) return null;
      const result = await oneShot({
        idempotencyKey: createHash('sha256')
          .update(JSON.stringify([scope.runId, scope.editId, phase, artifactId, attempt]))
          .digest('hex'),
        prompt,
        requestedCli: work.requestedCli,
        cliModels: quorumCliModels(work),
        timeoutMs: 300_000,
      });
      // A timeout or another host may have resolved this phase during the call.
      active = await current();
      return active ? result : null;
    };
    if (phase === 'PLANNING') {
      const out = await generate(buildPlanPrompt(work), work.artifact.id, 1);
      if (!active) return { accepted: true };
      const plan = out?.ok && typeof out.text === 'string' ? extractJsonObject(out.text) : null;
      if (Array.isArray(plan?.items)) await activities.recordQuorumPlan({ ...scope, plan });
      else await activities.closeQuorumEdit({ ...scope, fromState: phase });
    } else {
      const rewrites = await generateCandidates(work, generate);
      if (!active) return { accepted: true };
      if (rewrites) await activities.applyQuorumEdit({ ...scope, rewrites });
      else await activities.closeQuorumEdit({ ...scope, fromState: phase });
    }
    return { accepted: true };
  };
  return async ({ id, name, runId, executionId, payload }) => {
    const planning = name === 'quorum-edit-requested';
    if (!planning && name !== 'quorum-edit-decided') return { accepted: false };
    const keys = ['projectId', 'intentId', 'editId', 'runId'];
    requireFields(payload, keys);
    for (const key of keys) requireIdentifier(payload[key], key);
    const { projectId, intentId, editId } = payload;
    if (
      executionId !== intentId ||
      payload.runId !== runId ||
      id !== 'quorum:' + editId + (planning ? ':requested' : ':decided')
    )
      return { accepted: false };
    const key = JSON.stringify([projectId, intentId, runId, id]);
    if (!inFlight.has(key)) {
      const phase = planning ? 'PLANNING' : 'APPLYING';
      inFlight.set(
        key,
        run({ projectId, intentId, editId, runId }, phase).finally(() => inFlight.delete(key)),
      );
    }
    return inFlight.get(key);
  };
}
