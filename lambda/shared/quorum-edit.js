import { extractArtifactStructure } from './artifact-extractors.js';
import {
  htmlArtifactRefusal,
  isHtmlDocument,
  keepsHtml,
  sectionHeadings,
} from './html-artifact.js';

export const REWRITE_DOC_LIMIT = 48 * 1024; // max size of a doc we rewrite whole

export const bounded = (text, limit) => String(text ?? '').slice(0, limit);

// ── Rewrite structure guard ──────────────────────────────────────────────────
// Field incident (2026-07-09): one-shot rewrites silently DROPPED the fenced
// YAML structured blocks (`requirements:`, `stories:`, …) that
// extractArtifactStructure machine-parses into typed graph items. The
// post-apply derive then honestly reconciled to the new content — superseding
// EVERY previously derived item ("we lost all derived artifacts"). A rewrite
// is a consistency edit, never a structural demolition — so any rewrite that
// loses the structured block, empties it, breaks its parse, or flattens all
// section headings is REFUSED (the caller retries with a corrective reminder,
// then gives up and leaves the artifact stale instead of writing damage).
export const checkRewriteStructure = ({ artifactType, artifactId, before, after }) => {
  const prev = extractArtifactStructure({ artifactType, artifactId, content: before });
  const next = extractArtifactStructure({ artifactType, artifactId, content: after });
  const beforeIsHtml = isHtmlDocument(before);
  const afterIsHtml = isHtmlDocument(after);
  const problems = [];
  if (prev.structuredPresent && !next.structuredPresent) {
    problems.push(
      `the machine-parsed fenced YAML block (top-level \`${prev.structuredKey}:\`) was dropped`,
    );
  }
  if (next.structuredPresent && next.error) {
    problems.push(`the \`${next.structuredKey}:\` block no longer parses: ${next.error}`);
  }
  if (
    prev.structuredPresent &&
    next.structuredPresent &&
    prev.items.length > 0 &&
    next.items.length === 0
  ) {
    problems.push(`the \`${prev.structuredKey}:\` block lost all of its entries`);
  }
  // An HTML document's sections are its <h2> elements, which the markdown
  // splitSections read cannot see at all — so each side is counted by the rule
  // of the shape it has (a markdown side keeps its old behavior, and a
  // markdown -> HTML rewrite is judged on both counts).
  const beforeSections = beforeIsHtml ? sectionHeadings(before) : prev.sections;
  const afterSections = afterIsHtml ? sectionHeadings(after) : next.sections;
  if (beforeSections.length >= 2 && afterSections.length === 0) {
    problems.push('every section heading was removed');
  }
  // A visual artifact stored as HTML stays HTML: answering in markdown would
  // silently replace the rendered document with prose. A legacy HTML document of
  // a non-visual type has no format it may keep — HTML is refused for it — so
  // rewriting it to markdown is the conversion to the only allowed format, and
  // an HTML answer is refused by htmlArtifactRefusal alone. Markdown -> HTML
  // stays allowed (htmlArtifactRefusal still refuses HTML for non-visual types).
  if (keepsHtml(artifactType, before) && !afterIsHtml) {
    problems.push(`Artifact type \`${artifactType}\` must stay a complete HTML document`);
  }
  const htmlRefusal = htmlArtifactRefusal(artifactType, after);
  if (htmlRefusal) problems.push(htmlRefusal);
  return {
    ok: problems.length === 0,
    problems,
    beforeItems: prev.items.length,
    afterItems: next.items.length,
  };
};

// Normalize Quorum's raw plan answer against the ACTUAL downstream closure:
// fabricated ids are dropped, duplicates collapse, unknown actions degrade to
// verify-unaffected, and closure artifacts the model skipped are appended as
// explicitly-unassessed verify items — the human sees the WHOLE closure,
// never a subset the model happened to mention. Enforcement by construction:
// only items produced here can ever be approved/applied.
export const sanitizePlan = ({ parsed, downstream = [] }) => {
  const byId = new Map(downstream.map((d) => [d.id, d]));
  const seen = new Set();
  const items = [];
  for (const raw of Array.isArray(parsed?.items) ? parsed.items : []) {
    const id = typeof raw?.artifactId === 'string' ? raw.artifactId : null;
    if (!id || !byId.has(id) || seen.has(id)) continue;
    seen.add(id);
    const d = byId.get(id);
    items.push({
      artifactId: id,
      title: d.title ?? null,
      artifactType: d.artifactType ?? null,
      depth: d.depth ?? 1,
      action: raw.action === 'update' ? 'update' : 'verify-unaffected',
      rationale: bounded(raw.rationale, 600),
      proposedChange: bounded(raw.proposedChange, 1200),
    });
  }
  for (const d of downstream) {
    if (seen.has(d.id)) continue;
    items.push({
      artifactId: d.id,
      title: d.title ?? null,
      artifactType: d.artifactType ?? null,
      depth: d.depth ?? 1,
      action: 'verify-unaffected',
      rationale: 'Not explicitly assessed by Quorum — review before approving.',
      proposedChange: '',
      unassessed: true,
    });
  }
  return { summary: bounded(parsed?.summary, 1000), items };
};
