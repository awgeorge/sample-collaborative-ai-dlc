// record-learning — write a human-authored learning into the project's rule
// stack, from the approval gate.
//
// Invoked by the orchestrator (durable step) when an `approve` answer carries a
// non-empty `learnings` text — the stage learnings ritual, which rides
// the existing validation gate instead of adding a second human turn per stage.
// The write itself is exactly the one `record_learning_rule` performs for an
// agent; the orchestrator cannot perform it because it has no Neptune access, and
// the container is the only VPC-attached component on this path (the same reason
// `record-pr` exists).
//
// A human learning always lands on the `project-learnings` layer: an ORG or TEAM
// guardrail is a deliberate, wider-scoped act, and silently promoting one stage's
// note to a cross-project rule would be a surprise the gate never asked about.
//
// The id is derived from the stage instance and the content so a replayed durable
// step upserts the same vertex instead of accumulating near-duplicates.
//
// Returns values, never throws for expected conditions:
//   { ok: true, id, layer }                          — the rule was written
//   { ok: false, reason: 'missing_input' }            — no identity / empty text
//   { ok: false, reason: 'record_failed', detail }    — infra error

import { buildGateLearning, learningId, learningTitle } from '../../shared/gate-learning.js';
import { closeEngineGraph, engineGraphOpener } from '../engine-graph.js';

export const recordLearning = async (payload, deps) => {
  const {
    projectId,
    intentId,
    executionId,
    stageInstanceId = null,
    stageId = null,
    unitSlug = null,
    sectionIndex = null,
    learnings,
    recordedBy = null,
    recordedByName = null,
  } = payload ?? {};
  const { store, broadcast = async () => {} } = deps ?? {};
  const openEngineGraph = engineGraphOpener(deps);

  const rule = buildGateLearning({
    stageId,
    stageInstanceId,
    learnings,
    recordedBy,
    recordedByName,
  });
  if (!projectId || !intentId || !executionId || !rule) {
    return { ok: false, reason: 'missing_input' };
  }

  const { id, title, layer } = rule;
  let graph;
  try {
    graph = await openEngineGraph({ projectId, intentId, executionId, stageInstanceId });
    const written = await graph.recordLearningRule(rule);
    await store
      ?.appendEvent?.({
        executionId,
        type: 'v2.learning.recorded',
        stageInstanceId,
        unitSlug,
        sectionIndex,
        actor: recordedByName ?? recordedBy ?? 'human',
        summary: `${recordedByName || 'Someone'} recorded a learning at the ${stageId ?? 'stage'} gate: ${title}`,
        detail: { id, layer: written?.layer ?? layer },
      })
      .catch(() => {});
    await broadcast({
      executionId,
      intentId,
      projectId,
      action: 'agent.note',
      stageInstanceId,
      unitSlug,
      sectionIndex,
      kind: 'learning',
      note: `learning recorded: ${title}`,
    }).catch(() => {});
    return { ok: true, id, layer: written?.layer ?? layer };
  } catch (e) {
    // The ritual must NEVER fail the run: the stage is already approved and the
    // human's decision stands. The failure becomes a loud timeline event so the
    // lost learning is visible instead of silently dropped.
    await store
      ?.appendEvent?.({
        executionId,
        type: 'v2.learning.record_failed',
        stageInstanceId,
        unitSlug,
        sectionIndex,
        actor: 'agentcore',
        summary: `Learning offered at the ${stageId ?? 'stage'} gate could not be recorded: ${e.message}`,
        detail: { id },
      })
      .catch(() => {});
    return { ok: false, reason: 'record_failed', detail: e.message };
  } finally {
    await closeEngineGraph(graph);
  }
};

export const __test = { learningId, learningTitle };
