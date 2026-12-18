// Exact identity of a final-delivery create request. Every run of an intent
// shares one intent branch, so a closed or merged pull request on it is this
// run's own only if it carries this run's marker. The marker is random: it
// carries no intent, project, user or credential data. Final delivery persists
// it on the repository row in the fenced write that records the create request,
// writes it into the pull request description, and the provider-side inspection
// reads it back. Timestamps and list order never establish ownership.
import { randomBytes } from 'node:crypto';

const MARKER = /aidlc-delivery-[0-9a-f]{32}/g;

export const newDeliveryMarker = () => `aidlc-delivery-${randomBytes(16).toString('hex')}`;

// A trailing HTML comment: hidden where the description renders Markdown, and
// never something a reviewer has to edit.
export const withDeliveryMarker = (body, marker) =>
  `${body ?? ''}\n\n<!-- aidlc-delivery: ${marker} -->`;

export const deliveryMarkers = (text) => [...new Set(String(text ?? '').match(MARKER) ?? [])];

// Which pull request on the shared intent branch is this run's. Every run of an
// intent publishes from the same branch, so the provider also lists earlier
// runs' pull requests and ones opened by hand. Ownership is decided over the
// complete list, by exact identity only: the delivery marker this run wrote
// into its create request (lambda/shared/delivery-marker.js). Timestamps, list
// order and the target branch are never evidence: a reviewer can retarget this
// run's pull request and it keeps its marker. "Request recorded" means the
// repository row has createRequestedAt or a marker (both are written together):
// this run may have created a pull request whose response was lost. Rows from
// earlier heads have createRequestedAt without a marker.
//
// Candidate on the intent branch (any target   | no request recorded   | request recorded
// unless stated)                                |                       |
// ----------------------------------------------|-----------------------|----------------------
// open PR onto the captured target              | current PR (reused)   | current PR (reused)
// open PR onto another target only             | refused (no retarget) | refused (no retarget)
// one closed/merged PR with this row's marker,  | -                     | this run's: refused
//   onto the captured target                    |                       |
// one closed/merged PR with this row's marker,  | -                     | this run's, retargeted:
//   onto another target                         |                       |   refused
// two or more closed/merged with this marker   | -                     | uncertain
// closed/merged PR, another run's marker        | ignored               | ignored
// closed/merged PR without a marker             | ignored               | uncertain
// none of the above                             | publish (create)      | publish (create)
//
// The rows apply top to bottom. "Uncertain" never adopts and never creates: an
// unmarked closed PR may be this run's after its description was edited. A new
// run has no recorded request, so it is never blocked by one.
export const selectDeliveryPr = (pullRequests, { branch, baseBranch, marker, requested }) => {
  const onBranch = (pullRequests ?? []).filter((pr) => pr.sourceBranch === branch);
  const open = onBranch.filter((pr) => pr.state === 'open');
  const current = open.find((pr) => pr.targetBranch === baseBranch);
  if (current) return { kind: 'open', pr: current };
  if (open.length) return { kind: 'retargeted' };
  const terminal = onBranch.filter((pr) => pr.state !== 'open');
  const own = marker ? terminal.filter((pr) => pr.markers?.includes(marker)) : [];
  if (own.length > 1) return { kind: 'uncertain' };
  if (own.length === 1)
    return own[0].targetBranch === baseBranch
      ? { kind: 'own', pr: own[0] }
      : { kind: 'retargeted', pr: own[0] };
  if ((requested || Boolean(marker)) && terminal.some((pr) => !pr.markers?.length))
    return { kind: 'uncertain' };
  return { kind: 'none' };
};
