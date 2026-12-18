// Match the existing durable callbacks. The human review clock starts when
// the plan becomes visible, independent of planning time or signal retries.
export const QUORUM_PHASE_HOURS = Object.freeze({
  PLANNING: 1,
  AWAITING_APPROVAL: 72,
  APPLYING: 4,
});
