// Shared helpers for the Quorum-edit container commands
// (quorum-edit-plan-start / quorum-edit-apply-start). Pure where possible so
// the plan sanitization, fence stripping and the rewrite structure guard are
// unit-testable without a CLI or a graph.

import { renderStructureContract } from '../../shared/artifact-structure-contract.js';
import { keepsHtml } from '../../shared/html-artifact.js';
import {
  REWRITE_DOC_LIMIT,
  bounded,
  checkRewriteStructure,
  sanitizePlan,
} from '../../shared/quorum-edit.js';

export { REWRITE_DOC_LIMIT, bounded, checkRewriteStructure, sanitizePlan };

// Bounded content windows: Quorum edits are coordinated document rewrites,
// not whole-corpus analysis. A document beyond the rewrite limit is refused
// for automated rewriting (the human edits it directly instead) — silently
// truncating a rewrite would DESTROY the tail of the document.
export const PLAN_CONTEXT_DOC_LIMIT = 6 * 1024; // per downstream doc in the plan prompt
export const PLAN_TARGET_DOC_LIMIT = 24 * 1024; // target doc in the plan prompt
// A model asked for "the complete updated markdown document" often wraps the
// answer in a code fence anyway. Unwrap ONLY when the entire answer is one
// fenced block — inner fences are document content.
export const stripMarkdownFence = (text = '') => {
  const body = String(text ?? '').trim();
  const match = /^```[a-zA-Z]*\r?\n([\s\S]*?)\r?\n```$/.exec(body);
  return match ? match[1] : body;
};

// Prompt rules that keep a rewrite structure-safe. Fence preservation for every
// markdown document, the heading rule of the document's own shape, plus the
// SAME machine-readable structure contract the stage prompts inject for types
// with a registered extraction spec — so what a rewrite is told to preserve and
// what the parser reads cannot drift.
export const structurePreservationRules = (artifactType, content) => {
  const html = keepsHtml(artifactType, content);
  const lines = ['STRUCTURE PRESERVATION (mandatory):'];
  // A complete HTML document carries no fenced YAML block, and its sections are
  // <h2> elements rather than markdown headings; a legacy HTML document of a
  // non-visual type is rewritten to markdown, so it follows the markdown rules.
  if (!html) {
    lines.push(
      '- Keep every fenced code block (``` … ```) from the original document. Fenced YAML blocks are machine-parsed into the business graph — deleting one destroys derived data.',
      '- If the change affects entries inside a fenced YAML block, edit/add entries while keeping the block, its top-level key, and its field shape intact. Keep existing ids stable.',
    );
  }
  lines.push(
    html
      ? '- Keep every `<h2>` section heading; restructure only where the change requires it.'
      : '- Keep the markdown section headings; restructure only where the change requires it.',
  );
  const contract = renderStructureContract(String(artifactType ?? ''));
  if (contract) {
    lines.push(
      '',
      'This document type carries a machine-parsed structured block. Its contract:',
      contract,
    );
  }
  return lines.join('\n');
};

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
