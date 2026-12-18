import { renderStructureContract } from './artifact-structure-contract.js';
import { isHtmlDocument, keepsHtml } from './html-artifact.js';
import { bounded, checkRewriteStructure } from './quorum-edit.js';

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

export const buildPlanPrompt = ({ artifact, changeDescription, downstream, requestedByName }) => {
  const lines = [
    'You are Quorum, a collaboration-oriented assistant coordinating a post-hoc edit of project documents.',
    'A human wants to change ONE document. Documents downstream of it (derived from it, consuming it, or citing it) may drift out of sync.',
    'Assess EACH downstream artifact: does it need an update to stay consistent with the requested change, or does it remain valid as-is?',
    '',
    'Respond with ONLY a JSON object, no prose, in this exact shape:',
    '{"summary": "<1-3 sentences on the overall impact>", "items": [{"artifactId": "<id>", "action": "update" | "verify-unaffected", "rationale": "<why, one or two sentences>", "proposedChange": "<what would change, short>"}]}',
    'Rules: every artifactId MUST be one of the downstream artifact ids listed below. Include every downstream artifact exactly once. No markdown, no code fences.',
    '',
    `Requested by: ${requestedByName || 'unknown'}`,
    `Requested change to "${artifact.title || artifact.id}" (${artifact.artifact_type ?? 'document'}):`,
    changeDescription,
    '',
    '--- TARGET DOCUMENT (current content) ---',
    bounded(artifact.content, PLAN_TARGET_DOC_LIMIT),
    '--- END TARGET DOCUMENT ---',
    '',
    `Downstream artifacts (${downstream.length}):`,
  ];
  for (const d of downstream) {
    lines.push(
      '',
      `- artifactId: ${JSON.stringify(d.id)}`,
      `  type: ${d.artifactType ?? 'unknown'} · title: ${d.title ?? d.id} · relation: ${(d.via ?? []).join(', ')} · depth: ${d.depth}`,
      `  content (bounded):`,
      bounded(d.content ?? '', PLAN_CONTEXT_DOC_LIMIT),
    );
  }
  if (downstream.length === 0) {
    lines.push('(none — the change affects only the target document)');
  }
  return lines.join('\n');
};

// The answer must come back in the format the document's TYPE allows: an HTML
// visual artifact rewritten to markdown would replace the rendered page with
// prose, so it is asked for as a document of its own kind. A legacy HTML
// document of a non-visual type holds a format its type refuses, so it is asked
// for as markdown and told to convert.
const completeDocumentInstruction = (artifactType, content) => {
  if (keepsHtml(artifactType, content))
    return 'Respond with ONLY the complete updated HTML document — no commentary, no code fences around the whole document. It must stay one static, self-contained HTML page: no scripts, nothing external.';
  if (isHtmlDocument(content)) {
    return (
      'Respond with ONLY the complete updated markdown document — no commentary, no code fences around the whole document. ' +
      'This document is currently HTML but this type must be markdown, so convert it and keep each `<h2>` section as a `##` heading.'
    );
  }
  return 'Respond with ONLY the complete updated markdown document — no commentary, no code fences around the whole document.';
};

// Rewrite the TARGET document per the human's requested change.
// `structureFeedback` carries the guard's findings on a retry — the previous
// answer damaged the machine-parsed structure and the model must fix that.
export const buildTargetRewritePrompt = ({ artifact, changeDescription, structureFeedback }) =>
  [
    'You are Quorum, applying a human-requested change to a project document.',
    'Rewrite the document below applying the requested change. Preserve the document structure, headings, tone and everything not affected by the change.',
    structurePreservationRules(artifact.artifact_type, artifact.content),
    ...(structureFeedback
      ? [
          '',
          `YOUR PREVIOUS ATTEMPT WAS REJECTED because ${structureFeedback}. Produce the FULL document again with that fixed.`,
        ]
      : []),
    completeDocumentInstruction(artifact.artifact_type, artifact.content),
    '',
    `Document: "${artifact.title || artifact.id}" (${artifact.artifact_type ?? 'document'})`,
    `Requested change: ${changeDescription}`,
    '',
    '--- CURRENT DOCUMENT ---',
    String(artifact.content ?? ''),
    '--- END DOCUMENT ---',
  ].join('\n');

// Rewrite a DOWNSTREAM document so it stays consistent with the updated
// upstream. The approved plan item's rationale/proposedChange scope the edit.
export const buildDownstreamRewritePrompt = ({
  artifact,
  upstream,
  changeDescription,
  item,
  structureFeedback,
}) =>
  [
    'You are Quorum, propagating an upstream document change into a dependent document.',
    `The upstream document "${upstream.title || upstream.id}" was just changed as follows: ${changeDescription}`,
    `The approved update plan says this document needs: ${item.proposedChange || item.rationale || 'consistency updates for the upstream change'}`,
    'Rewrite the dependent document below so it is consistent with the updated upstream. Change ONLY what the upstream change requires; preserve structure, headings, tone and unaffected content.',
    structurePreservationRules(artifact.artifact_type, artifact.content),
    ...(structureFeedback
      ? [
          '',
          `YOUR PREVIOUS ATTEMPT WAS REJECTED because ${structureFeedback}. Produce the FULL document again with that fixed.`,
        ]
      : []),
    completeDocumentInstruction(artifact.artifact_type, artifact.content),
    '',
    '--- UPDATED UPSTREAM DOCUMENT (bounded) ---',
    bounded(upstream.content, PLAN_TARGET_DOC_LIMIT),
    '--- END UPSTREAM ---',
    '',
    `--- DEPENDENT DOCUMENT: "${artifact.title || artifact.id}" (${artifact.artifact_type ?? 'document'}) ---`,
    String(artifact.content ?? ''),
    '--- END DOCUMENT ---',
  ].join('\n');

// Reuse the same corrective retry and document guards on both hosts. Callers
// own model routing, usage records and any progress notifications.
export async function generateQuorumRewrite({ artifact, buildPrompt, generate, onRejection }) {
  let feedback = null;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const out = await generate(buildPrompt(feedback), attempt);
    const content = out?.ok && typeof out.text === 'string' ? stripMarkdownFence(out.text) : '';
    if (!content.trim()) return { ok: false, reason: out?.reason ?? 'rewrite_failed' };
    const check = checkRewriteStructure({
      artifactType: artifact.artifact_type,
      artifactId: artifact.id,
      before: artifact.content ?? '',
      after: content,
    });
    if (check.ok) return { ok: true, content };
    feedback = check.problems.join('; ');
    await onRejection?.(feedback, attempt);
  }
  return { ok: false, reason: 'structure_lost', detail: feedback };
}
