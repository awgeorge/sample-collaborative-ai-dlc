import { requireFields, requireIdentifier } from './contracts.js';

// A checkpoint contains two explicit trees. The credential home and all
// control-plane configuration live outside both. No archive extraction.
export const checkpointLimit = 16 * 1024 * 1024;
export const checkpointEntries = 10000;
export const checkpointPathLimit = 1024;
const keyPattern = /^[a-f0-9]{64}$/;
const invalid = () => new Error('Invalid intent workspace checkpoint');

// These directories are runtime-owned and never part of a hosted checkout.
export const reservedGitHubPath = (path) =>
  /(^|\/)(\.git|\.aidlc|\.kiro|\.kiro-data|\.opencode-data|node_modules)(\/|$)/i.test(path);

export const protectedGitHubWorkflow = (path) => /^\.github\/workflows(\/|$)/i.test(path);

export function validateEntry(name, kind) {
  if (
    typeof name !== 'string' ||
    Buffer.byteLength(name) > checkpointPathLimit ||
    /[\\:\p{Cc}]/u.test(name) ||
    !['dir', 'file', 'exec'].includes(kind)
  )
    throw invalid();
  const parts = name.split('/');
  if (
    !['workspace', 'conversation'].includes(parts[0]) ||
    parts.length < 2 ||
    parts.length > 64 ||
    parts.some(
      (p) =>
        !p ||
        p === '.' ||
        p === '..' ||
        p.endsWith('.') ||
        p.endsWith(' ') ||
        /^(?:\.env(?:\..*)?|\.npmrc|\.netrc|\.git-credentials|\.ssh|\.aws|\.azure|\.docker|\.gnupg|\.config|credentials\.json|auth\.json|\.copilot|\.claude|\.codex|\.kiro|\.aidlc-engine)$/i.test(
          p,
        ),
    )
  )
    throw invalid();
  const git = parts.findIndex((p) => p.toLowerCase() === '.git');
  if (git !== -1) {
    const sub = parts.slice(git + 1).join('/');
    if (
      parts[0] !== 'workspace' ||
      parts[git] !== '.git' ||
      kind === 'exec' ||
      (sub === ''
        ? kind !== 'dir'
        : !/^(?:HEAD|index|shallow|packed-refs|refs(?:\/(?:heads|remotes|tags)(?:\/[\w./-]+)?)?|objects(?:\/(?:[a-f0-9]{2}(?:\/[a-f0-9]{38,62})?|pack(?:\/pack-[a-f0-9]{40,64}\.(?:pack|idx|rev))?))?)$/.test(
            sub,
          ))
    )
      throw invalid();
  }
}

// Never serialize a supplied bearer, CLI material or known credential format.
// Both sides validate independently, including after a cold blob read.
export function checkContent(bytes, secrets = []) {
  if (
    secrets.some((value) => value && bytes.includes(value)) ||
    /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|https?:\/\/[^\s/@:]+:[^\s/@]+@|\b(?:gh[pousr]_|github_pat_)[a-zA-Z0-9_]{20,}|\beyJ[\w-]{15,}\.eyJ[\w-]+\.[\w-]+/.test(
      bytes.toString('latin1'),
    )
  )
    throw invalid();
}

export function validateCheckpoint(value, expectedKey, secrets = []) {
  requireFields(value, [
    'version',
    'dispatchId',
    'stageInstanceId',
    'cli',
    'cliSessionId',
    'entries',
  ]);
  if (
    value.version !== 1 ||
    !keyPattern.test(expectedKey) ||
    value.dispatchId !== expectedKey ||
    !Array.isArray(value.entries) ||
    value.entries.length > checkpointEntries ||
    Buffer.byteLength(JSON.stringify(value)) > checkpointLimit
  )
    throw invalid();
  requireIdentifier(value.stageInstanceId, 'stageInstanceId');
  const session = value.cliSessionId;
  if (session !== null) {
    requireIdentifier(value.cli, 'cli');
    requireIdentifier(session, 'cliSessionId');
    if (![session, value.cli].every((id) => /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,255}$/.test(id)))
      throw invalid();
  } else if (value.cli !== null) throw invalid();
  const seen = new Map([
    ['workspace', 'dir'],
    ['conversation', 'dir'],
  ]);
  let conversation = false;
  for (const entry of value.entries) {
    if (!Array.isArray(entry) || entry.length !== 3) throw invalid();
    const [name, kind, data] = entry;
    validateEntry(name, kind);
    if (
      seen.has(name) ||
      seen.get(name.slice(0, name.lastIndexOf('/'))) !== 'dir' ||
      typeof data !== 'string'
    )
      throw invalid();
    seen.set(name, kind);
    const bytes = Buffer.from(data, 'base64');
    if (bytes.toString('base64') !== data || (kind === 'dir' && data)) throw invalid();
    if (name.startsWith('conversation/') && bytes.length) conversation = true;
    checkContent(bytes, secrets);
  }
  if (Boolean(session) !== conversation) throw invalid();
  checkContent(Buffer.from(JSON.stringify(value)), secrets);
  return value;
}

const equal = (a, b) => a?.[1] === b?.[1] && a?.[2] === b?.[2];

// The controller applies each lane's changes relative to the exact snapshot
// it started from. Never import another lane's CLI session or overwrite a
// conflicting edit. Validate the resulting tree too (including parent paths).
export function mergeIntentWorkspace({ base, head, lane, dispatchId }) {
  const files = (checkpoint) =>
    new Map(
      validateCheckpoint(checkpoint, checkpoint.dispatchId)
        .entries.filter(([path]) => path.startsWith('workspace/'))
        .map((entry) => [entry[0], entry]),
    );
  const prior = files(base);
  const incoming = files(lane);
  const merged = files(head);
  for (const name of new Set([...prior.keys(), ...incoming.keys()])) {
    const from = prior.get(name),
      to = incoming.get(name);
    if (equal(from, to)) continue;
    const current = merged.get(name);
    if (!equal(current, from) && !equal(current, to)) throw invalid();
    if (to) merged.set(name, to);
    else merged.delete(name);
  }
  return validateCheckpoint(
    {
      version: 1,
      dispatchId,
      stageInstanceId: lane.stageInstanceId,
      cli: null,
      cliSessionId: null,
      entries: [...merged.keys()].toSorted().map((name) => merged.get(name)),
    },
    dispatchId,
  );
}
