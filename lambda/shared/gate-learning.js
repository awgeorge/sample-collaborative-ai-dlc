// Stable identity and attribution for human learning rules across workflow hosts.
import { createHash } from 'node:crypto';

const LEARNING_LAYER = 'project-learnings';
const MAX_TITLE = 80;
const MAX_CONTENT = 4000;

export const learningId = ({ stageId, stageInstanceId, content }) =>
  `gate-learning-${String(stageId ?? stageInstanceId ?? 'stage')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '')}-${createHash('sha256')
    .update(`${stageInstanceId ?? ''}\u0000${content}`)
    .digest('hex')
    .slice(0, 12)}`;

// The first sentence (or the first line), clipped — a title is a handle, and the
// full text is already the content.
export const learningTitle = (content) => {
  const firstLine = content.split(/\r?\n/).find((line) => line.trim()) ?? content;
  const sentence = firstLine.split(/(?<=[.!?])\s/)[0] ?? firstLine;
  const trimmed = sentence.trim();
  return trimmed.length > MAX_TITLE ? `${trimmed.slice(0, MAX_TITLE - 1)}…` : trimmed;
};

export function buildGateLearning({
  stageId,
  stageInstanceId,
  learnings,
  recordedBy,
  recordedByName,
}) {
  const content = String(learnings ?? '')
    .trim()
    .slice(0, MAX_CONTENT);
  if (!content) return null;
  return {
    id: learningId({ stageId, stageInstanceId, content }),
    title: learningTitle(content),
    content,
    layer: LEARNING_LAYER,
    props: {
      ...(recordedBy ? { recorded_by: recordedBy } : {}),
      ...(recordedByName ? { recorded_by_name: recordedByName } : {}),
      ...(stageId ? { recorded_at_stage: stageId } : {}),
      source: 'gate-learnings-ritual',
    },
  };
}
