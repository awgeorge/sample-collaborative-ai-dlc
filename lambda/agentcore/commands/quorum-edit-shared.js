// Shared helpers for the Quorum-edit container commands
// (quorum-edit-plan-start / quorum-edit-apply-start). Pure where possible so
// the plan sanitization, fence stripping and the rewrite structure guard are
// unit-testable without a CLI or a graph.

import {
  PLAN_CONTEXT_DOC_LIMIT,
  PLAN_TARGET_DOC_LIMIT,
  stripMarkdownFence,
  structurePreservationRules,
} from '../../shared/quorum-edit-prompts.js';
export {
  PLAN_CONTEXT_DOC_LIMIT,
  PLAN_TARGET_DOC_LIMIT,
  stripMarkdownFence,
  structurePreservationRules,
};
import {
  REWRITE_DOC_LIMIT,
  bounded,
  checkRewriteStructure,
  sanitizePlan,
} from '../../shared/quorum-edit.js';

export { REWRITE_DOC_LIMIT, bounded, checkRewriteStructure, sanitizePlan };

// One artifact (full row incl. content), intent-scoped, through the engine
// graph. Null when absent or superseded — an edit against a rewound-away
// artifact is a bug.
export const fetchArtifactForEdit = (graph, _intentId, artifactId) =>
  graph.getArtifactForEdit({ artifactId });

// The rest of an edit's graph work, in the injectable shape the Quorum jobs
// use. Origin, actor and the stale reason are fixed by the graph operation.
export const fetchClosureForEdit = ({ graph, artifactId }) =>
  graph.fetchDownstreamClosure({ artifactId });
export const applyQuorumEdit = ({ graph, artifactId, editId, content }) =>
  graph.applyArtifactEdit({ artifactId, editId, content });
export const markClosureStale = ({ graph, sourceArtifactId, artifactIds, editId }) =>
  graph.markArtifactsStale({ sourceArtifactId, artifactIds, editId });
export const verifyUnaffected = ({ graph, artifactId, note }) =>
  graph.verifyArtifact({ artifactId, note });

// Progress emitter: persisted OUTPUT# chunk (restore-on-reload, keyed under
// the qedit pane) + live `agent.output` broadcast — the exact contract the
// AgentStreamPanel/IntentContext panes already speak. Best-effort.
export const makeProgressEmitter = ({
  store,
  broadcast,
  executionId,
  intentId,
  projectId,
  editId,
}) => {
  const paneKey = `qedit-${editId}`;
  return async (text) => {
    const content = `${text}\n`;
    let seq;
    try {
      const row = await store?.appendOutput?.({
        executionId,
        stageInstanceId: paneKey,
        kind: 'text',
        content,
      });
      seq = row?.seq;
    } catch {
      /* durable copy is best-effort */
    }
    try {
      await broadcast?.({
        action: 'agent.output',
        executionId,
        intentId,
        projectId,
        stageInstanceId: paneKey,
        ...(seq != null ? { seq } : {}),
        kind: 'text',
        content,
      });
    } catch {
      /* live copy is best-effort */
    }
  };
};

export default {
  PLAN_CONTEXT_DOC_LIMIT,
  PLAN_TARGET_DOC_LIMIT,
  REWRITE_DOC_LIMIT,
  bounded,
  stripMarkdownFence,
  checkRewriteStructure,
  structurePreservationRules,
  sanitizePlan,
  fetchArtifactForEdit,
  fetchClosureForEdit,
  applyQuorumEdit,
  markClosureStale,
  verifyUnaffected,
  makeProgressEmitter,
};
