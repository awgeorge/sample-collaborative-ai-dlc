import { markOperationFailed } from './telemetry.js';
import { extractJsonObject } from '../extract-json-object.js';
import { quorumCliModels } from '../quorum-models.js';
import {
  buildPlanPrompt,
  buildTargetRewritePrompt,
  buildDownstreamRewritePrompt,
  generateQuorumRewrite,
} from '../quorum-edit-prompts.js';
import { parseQuorumSignal, quorumScope, quorumDispatchKey } from './quorum-signals.js';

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
export function createQuorumPhaseHandler({ activities, oneShot, dispatchBudgetMs = Infinity }) {
  if (typeof oneShot !== 'function') throw new TypeError('A Quorum dispatcher is required');
  const inFlight = new Map();
  const run = async (scope, phase) => {
    const stopAt = performance.now() + dispatchBudgetMs;
    const current = async () => (await activities.checkQuorumDeadline(scope)).state === phase;
    if (!(await current())) return { accepted: true };
    const work = await activities.readQuorumWork({ ...scope, phase });
    // A rejected decision or a replay of an already completed phase.
    if (!work) return { accepted: true };
    let active = true;
    const generate = async (prompt, artifactId, attempt) => {
      if (!active) return null;
      const timeoutMs = Math.min(300_000, Math.floor(stopAt - performance.now()));
      if (timeoutMs < 1) throw new Error('Quorum dispatch budget exhausted');
      const result = await oneShot({
        scope: { ...scope },
        phase,
        artifactId,
        attempt,
        idempotencyKey: quorumDispatchKey({ scope, phase, artifactId, attempt }),
        prompt,
        requestedCli: work.requestedCli,
        cliModels: quorumCliModels(work),
        timeoutMs,
      });
      // A timeout or another host may have resolved this phase during the call.
      active = await current();
      return active ? result : null;
    };
    const closeFailedPhase = async () => {
      const edit = await activities.closeQuorumEdit({ ...scope, fromState: phase });
      if (edit?.state === 'FAILED') markOperationFailed();
    };
    if (phase === 'PLANNING') {
      const out = await generate(buildPlanPrompt(work), work.artifact.id, 1);
      if (!active) return { accepted: true };
      const plan = out?.ok && typeof out.text === 'string' ? extractJsonObject(out.text) : null;
      if (Array.isArray(plan?.items)) await activities.recordQuorumPlan({ ...scope, plan });
      else await closeFailedPhase();
    } else {
      const rewrites = await generateCandidates(work, generate);
      if (!active) return { accepted: true };
      if (rewrites) await activities.applyQuorumEdit({ ...scope, rewrites });
      else await closeFailedPhase();
    }
    return { accepted: true };
  };
  return async (input, phase) => {
    if (phase !== 'PLANNING' && phase !== 'APPLYING') throw new TypeError('Invalid Quorum phase');
    const scope = quorumScope(input);
    const key = JSON.stringify([scope.projectId, scope.intentId, scope.runId, scope.editId, phase]);
    if (!inFlight.has(key)) {
      inFlight.set(
        key,
        run(scope, phase).finally(() => inFlight.delete(key)),
      );
    }
    return inFlight.get(key);
  };
}

export function createQuorumSignalHandler(options) {
  const handle = createQuorumPhaseHandler(options);
  return async (message) => {
    const signal = parseQuorumSignal(message);
    if (!signal) return { accepted: false };
    return handle(signal.scope, signal.action === 'requested' ? 'PLANNING' : 'APPLYING');
  };
}
