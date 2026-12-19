// Upper bounds on a saved draft: each text field, and the whole draft, which
// keeps the gate row well inside DynamoDB's item size limit.
const GATE_DRAFT_TEXT_MAX = 20_000;
const GATE_DRAFT_TOTAL_MAX = 100_000;
// Validate a draft against the gate's own questions. Like a submitted answer, an
// entry may carry text fields besides `selectedOptions` (`freeText` today); each
// is kept if it is text within the bound. Returns the draft to store, or an error.
export const validGateDraft = (data, questionCount) => {
  const answers = data?.answers;
  if (!Array.isArray(answers) || answers.length !== questionCount) {
    return { error: `answers must list one entry for each of the ${questionCount} questions` };
  }
  const stored = [];
  for (const entry of answers) {
    const { selectedOptions, ...texts } = entry ?? {};
    if (
      !Array.isArray(selectedOptions) ||
      !selectedOptions.every((i) => Number.isInteger(i) && i >= 0)
    ) {
      return { error: 'selectedOptions must be a list of option indexes' };
    }
    const kept = { selectedOptions };
    for (const [field, value] of Object.entries(texts)) {
      if (value === undefined || value === null || value === '') continue;
      if (typeof value !== 'string' || value.length > GATE_DRAFT_TEXT_MAX) {
        return { error: `${field} must be text of at most ${GATE_DRAFT_TEXT_MAX} characters` };
      }
      kept[field] = value;
    }
    stored.push(kept);
  }
  const agentNote = data.agentNote ?? '';
  if (typeof agentNote !== 'string' || agentNote.length > GATE_DRAFT_TEXT_MAX) {
    return { error: `agentNote must be text of at most ${GATE_DRAFT_TEXT_MAX} characters` };
  }
  const draft = { answers: stored, ...(agentNote ? { agentNote } : {}) };
  if (JSON.stringify(draft).length > GATE_DRAFT_TOTAL_MAX) {
    return { error: `The draft must be at most ${GATE_DRAFT_TOTAL_MAX} characters in total` };
  }
  return { draft };
};

// Only authenticated worker questions or evaluated controller reviews
// have collaborative editor state. A section mode choice never does.
export function gateDocumentKind(gate) {
  if (gate.kind === 'question' && gate.stageCallbackId) return 'sq';
  if (
    Array.isArray(gate.options) &&
    gate.options.includes('request-changes') &&
    ((gate.kind === 'validation' &&
      gate.validationEvidenceHash &&
      gate.validationOwnerHash &&
      gate.stageAttempt != null) ||
      (gate.kind === 'approval' && gate.batchEvidenceHash))
  )
    return 'review';
  return null;
}

// Only a submitted decision belongs on a completed gate or in worker reads.
export function withoutGateDraft(task) {
  if (!task || (!Object.hasOwn(task, 'draftAnswer') && !Object.hasOwn(task, 'draftFeedback')))
    return task;
  const {
    draftAnswer: _draft,
    draftFeedback: _feedback,
    draftSavedBy: _author,
    draftSavedAt: _time,
    ...gate
  } = task;
  return gate;
}
