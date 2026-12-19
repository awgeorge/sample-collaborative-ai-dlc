import { ContainerClient } from '@azure/storage-blob';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isQuorumPoolOrigin } from '../lambda/shared/platform/azure/quorum-configuration.js';
import { releaseGroup } from './azure-release-identity.mjs';
import {
  advanceChain,
  rollbackHistory,
  verifyChain,
  verifyCheckpoints,
} from './quorum-release-history.mjs';
import { intentFunctionTargets } from './package-azure-functions.mjs';
import { validateOperations } from './deploy-azure-functions.mjs';

const isHash = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const maxJournalBytes = 16384;
const journalName = 'applications.json';
const strongETag = (value) => typeof value === 'string' && /^"[^"\s]+"$/.test(value);
const isVersion = (value) =>
  typeof value === 'string' &&
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{7}Z$/.test(value) &&
  Number.isFinite(Date.parse(value)) &&
  new Date(value).toISOString().slice(0, 23) === value.slice(0, 23);

// Approvals identify immutable bytes, never a caller-provided URL or worker.
export function reconciliationApproval(value) {
  const pins = JSON.parse(value || 'null');
  if (
    !isVersion(pins?.source_version) ||
    !isVersion(pins.journal_version) ||
    pins.source_version >= pins.journal_version ||
    !isHash(pins.source_sha256) ||
    !isHash(pins.journal_sha256) ||
    !isHash(pins.history_sha256) ||
    Object.keys(pins).length !== 5
  )
    throw new Error('Expected protected Quorum journal versions and hashes');
  return pins;
}

export function approvedAnchor(value) {
  if (value === undefined || value === '') return;
  const anchor = JSON.parse(value);
  if (
    !isVersion(anchor?.version) ||
    !isHash(anchor.chain_sha256) ||
    Object.keys(anchor).length !== 2
  )
    throw new Error('Invalid protected Quorum journal anchor');
  return anchor;
}

export const journalTarget = (binding) => releaseJournalTarget(binding, 'quorum');
export const intentJournalTarget = (binding) => releaseJournalTarget(binding, 'intent');
function releaseJournalTarget(binding, kind) {
  releaseGroup(binding);
  const url =
    'https://' +
    binding.prefix +
    'objects.blob.core.windows.net/' +
    kind +
    '-releases/' +
    journalName;
  if (binding.journal_url !== url) throw new Error('Unexpected Quorum journal binding');
  return url;
}

export function validatePoolSettings(settings) {
  if (
    !Number.isSafeInteger(settings?.max_sessions) ||
    settings.max_sessions < 1 ||
    !['disabled', 'standard', 'business', 'enterprise', 'individual'].includes(
      settings.copilot_egress,
    ) ||
    !isHash(settings.route_sha256) ||
    !isHash(settings.public_key_sha256) ||
    Object.keys(settings).length !== 4
  )
    throw new Error('Invalid Quorum pool settings');
}

function validateWorker(record) {
  // Receipts written before pool retention remain usable for ZIP-only recovery.
  if (record?.pool_settings !== undefined) validatePoolSettings(record.pool_settings);
  if (
    !isHash(record?.sha256) ||
    typeof record.worker_digest !== 'string' ||
    !/^sha256:[a-f0-9]{64}$/.test(record.worker_digest) ||
    !isQuorumPoolOrigin(record.pool_origin)
  )
    throw new Error('Invalid Quorum release worker');
}

function workerSnapshot({ sha256, worker_digest, pool_origin, pool_settings }) {
  return { sha256, worker_digest, pool_origin, ...(pool_settings && { pool_settings }) };
}

function validateRecord(record, complete, intent) {
  validateWorker(record);
  const restore = record.restore_source !== undefined;
  const zip = record.zip_source !== undefined;
  if (intent && (restore || !record.pool_settings || (zip && !record.zip_source?.pool_settings)))
    throw new Error('Invalid intent release record');
  if (zip) {
    validateWorker(record.zip_source);
    if (
      !record.rollback ||
      restore ||
      record.zip_source.sha256 !== record.from ||
      !isDeepStrictEqual(record.zip_source, workerSnapshot(record.zip_source))
    )
      throw new Error('Invalid Quorum ZIP source');
  }
  if (
    (restore && (!record.rollback || !record.pool_settings || !isHash(record.restore_source))) ||
    Object.keys(record).length !==
      7 + Number(!!record.pool_settings) + Number(restore) + Number(zip) ||
    typeof record.revision !== 'string' ||
    !/^[a-f0-9]{40}$/.test(record.revision) ||
    typeof record.rollback !== 'boolean' ||
    (record.from === 'initial' ? record.rollback : !isHash(record.from)) ||
    record.from === record.sha256 ||
    (!restore && !record.operations?.length)
  )
    throw new Error('Invalid Quorum release record');
  validateOperations(record.operations, complete, intent ? intentFunctionTargets : undefined);
}

function validateState(state, scope) {
  if (
    state?.version !== 1 ||
    state.scope !== scope ||
    Object.keys(state).length !== 5 ||
    (!state.current && !state.pending)
  )
    throw new Error('Invalid Quorum release journal');
  const { current, previous, pending } = state;
  const intent = scope.endsWith('/intent');
  if (current !== null) validateRecord(current, true, intent);
  if (previous !== null) {
    validateRecord(previous, true, intent);
    if (!current || previous.sha256 === current.sha256)
      throw new Error('Invalid Quorum release history');
  }
  if (pending !== null) {
    validateRecord(pending, false, intent);
    if (
      pending.rollback
        ? !current ||
          !(
            matches(current, pending) ||
            (matches(previous, pending) && pending.from === current.sha256)
          )
        : pending.from !== (current?.sha256 ?? 'initial')
    )
      throw new Error('Inconsistent pending Quorum release');
  }
}

function matches(record, target) {
  return (
    record?.sha256 === target.sha256 &&
    record.revision === target.revision &&
    record.worker_digest === target.worker_digest &&
    record.pool_origin === target.pool_origin &&
    (!record.pool_settings || isDeepStrictEqual(record.pool_settings, target.pool_settings))
  );
}

const downloadJournal = (client) =>
  client.download(0, undefined, {
    maxRetryRequests: 0,
    abortSignal: AbortSignal.timeout(30000),
  });

async function readJournal(response, scope) {
  const { etag, contentLength, readableStreamBody } = response;
  if (
    !strongETag(etag) ||
    !Number.isSafeInteger(contentLength) ||
    contentLength < 1 ||
    contentLength > maxJournalBytes ||
    !readableStreamBody
  ) {
    readableStreamBody?.destroy();
    throw new Error('Invalid Quorum journal metadata');
  }
  const bytes = Buffer.alloc(contentLength);
  let offset = 0;
  for await (const chunk of readableStreamBody) {
    if (offset + chunk.length > contentLength) throw new Error('Oversized Quorum journal');
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  if (offset !== contentLength) throw new Error('Incomplete Quorum journal');
  const state = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  validateState(state, scope);
  return {
    state,
    version: response.versionId,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    parent: response.metadata?.quorumparent,
    recordedHash: response.metadata?.quorumsha256,
  };
}

function verifySnapshot(snapshot, item) {
  if (
    snapshot.version !== item.version ||
    snapshot.parent !== item.parent ||
    snapshot.recordedHash !== item.sha256
  )
    throw new Error('Unapproved Quorum journal version or metadata');
  if (item.sha256 && snapshot.sha256 !== item.sha256)
    throw new Error('Quorum journal content changed');
}

// A prefix listing can contain siblings. Only the exact bound journal
// contributes evidence. Version IDs preserve seven digits of precision.
async function listJournalVersions(container, head) {
  const listing = container.listBlobsFlat({
    prefix: journalName,
    includeVersions: true,
    includeDeleted: true,
    includeMetadata: true,
    abortSignal: AbortSignal.timeout(30000),
  });
  const versions = new Map();
  const markers = new Set();
  const maxPageSize = 256;
  const maxPages = 64;
  const endpoint = new URL('/', container.url).href;
  let marker;
  for await (const page of listing.byPage({ maxPageSize })) {
    const items = page.segment.blobItems;
    const next = page.continuationToken;
    if (
      page.serviceEndpoint !== endpoint ||
      page.containerName !== container.containerName ||
      page.prefix !== journalName ||
      (page.marker || undefined) !== marker ||
      items.length > maxPageSize ||
      (next && (markers.has(next) || markers.size + 1 >= maxPages || next.length > 4096))
    )
      throw new Error('Invalid or incomplete Quorum journal listing');
    for (const item of items) {
      if (!item.name?.startsWith(journalName))
        throw new Error('Unexpected Quorum journal listing scope');
      if (item.name !== journalName) continue;
      if (!head) throw new Error('Missing live Quorum journal with retained history');
      const id = item.versionId;
      if (
        item.snapshot ||
        !isVersion(id) ||
        id > head ||
        versions.has(id) ||
        !!item.isCurrentVersion !== (id === head)
      )
        throw new Error('Invalid Quorum journal version inventory');
      versions.set(id, {
        version: id,
        deleted: !!item.deleted,
        sha256: item.metadata?.quorumsha256,
        parent: item.metadata?.quorumparent,
      });
    }
    if (next) markers.add(next);
    marker = next;
  }
  if (head && !versions.has(head)) throw new Error('Missing current Quorum journal version');
  return [...versions.keys()]
    .toSorted()
    .toReversed()
    .map((version) => versions.get(version));
}

// This blob is the serialization point even across runners. A write that
// loses its response or races another runner must halt before another POST.
async function openJournal(binding, credential, httpClient, anchor, intent) {
  const scope =
    (binding.tenant_id + releaseGroup(binding)).toLowerCase() + (intent ? '/intent' : '');
  const url = intent ? intentJournalTarget(binding) : journalTarget(binding);
  const container = new ContainerClient(url.slice(0, url.lastIndexOf('/')), credential, {
    httpClient,
    retryOptions: { maxTries: 1, tryTimeoutInMs: 15000 },
    redirectOptions: { allowCrossOriginRedirects: false },
  });
  const blob = container.getBlockBlobClient(journalName);
  let response;
  try {
    response = await downloadJournal(blob);
  } catch (error) {
    if (error.statusCode !== 404 || error.code !== 'BlobNotFound') throw error;
  }
  let etag = response?.etag;
  const live = response
    ? await readJournal(response, scope)
    : { state: { version: 1, scope, current: null, previous: null, pending: null } };
  if (response && !isVersion(live.version)) throw new Error('Unapproved Quorum journal version');
  let head = live.version;
  const listVersions = () => listJournalVersions(container, head);
  const versions = await listVersions();
  if (intent && versions.some((item) => !item.sha256))
    throw new Error('Unlinked intent release checkpoint');
  let root = verifyChain(scope, versions, anchor);
  if (response) verifySnapshot(live, versions[0]);
  async function readVersion(version) {
    if (version === live.version) return live;
    const item = versions.find((entry) => entry.version === version);
    if (!item) throw new Error('Unapproved Quorum journal version');
    const snapshot = await readJournal(await downloadJournal(blob.withVersion(version)), scope);
    verifySnapshot(snapshot, item);
    return snapshot;
  }
  async function save(next) {
    validateState(next, scope);
    const bytes = Buffer.from(JSON.stringify(next));
    if (bytes.length > maxJournalBytes) throw new Error('Oversized Quorum journal');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const result = await blob.uploadData(bytes, {
      abortSignal: AbortSignal.timeout(30000),
      conditions: etag ? { ifMatch: etag } : { ifNoneMatch: '*' },
      blobHTTPHeaders: { blobContentType: 'application/json' },
      metadata: { quorumsha256: sha256, quorumparent: root },
    });
    if (
      !strongETag(result.etag) ||
      result.etag === etag ||
      !isVersion(result.versionId) ||
      (head && result.versionId <= head)
    )
      throw new Error('Missing Quorum journal version');
    etag = result.etag;
    head = result.versionId;
    versions.unshift({ version: head, deleted: false, parent: root, sha256 });
    root = advanceChain(root, head, sha256);
  }
  async function verifyInventory() {
    if (!isDeepStrictEqual(versions, await listVersions()))
      throw new Error('Quorum journal history changed during verification');
  }
  async function verifyVersion() {
    const properties = await blob.getProperties({ abortSignal: AbortSignal.timeout(30000) });
    if (properties.etag !== etag) throw new Error('Quorum release changed during verification');
    await verifyInventory();
  }
  // Export a nonsecret commitment only after the service acknowledges
  // the expected inventory. Never put a receipt back into its own hash.
  async function receipt(record) {
    await verifyVersion();
    if (!versions[0]?.sha256) return record;
    return { ...record, journal_anchor: { version: head, chain_sha256: root } };
  }
  return { ...live, readVersion, versions, verifyInventory, save, verifyVersion, receipt };
}

// Keep the precise source binding across a crash, even when replacing an
// incomplete release that never became "current". Only the journal can
// supply the destination pool. A dispatch cannot inject a replacement URL.
function restorationTarget({ current, previous, pending }, binding, candidate, from) {
  const source = pending ?? current;
  const retry =
    source?.sha256 === candidate.sha256 && source?.from === from && !!source?.restore_source;
  const destination = retry ? source : pending ? current : previous;
  const settings = binding.pool_settings;
  const fingerprint = createHash('sha256')
    .update(
      JSON.stringify([
        binding.worker_digest,
        binding.pool_origin,
        settings.max_sessions,
        settings.copilot_egress,
        settings.route_sha256,
        settings.public_key_sha256,
      ]),
    )
    .digest('hex');
  const approvedSource = retry
    ? source.restore_source === fingerprint
    : !pending?.rollback &&
      source?.sha256 === from &&
      source.worker_digest === binding.worker_digest &&
      source.pool_origin === binding.pool_origin &&
      isDeepStrictEqual(source.pool_settings, settings);
  if (
    !approvedSource ||
    !destination?.pool_settings ||
    candidate.sha256 !== destination.sha256 ||
    candidate.revision !== destination.revision ||
    candidate.worker_digest !== destination.worker_digest ||
    binding.worker_digest === destination.worker_digest ||
    destination.pool_settings.route_sha256 !== settings.route_sha256 ||
    destination.pool_settings.public_key_sha256 !== settings.public_key_sha256 ||
    destination.pool_settings.copilot_egress !== settings.copilot_egress ||
    new URL(destination.pool_origin).hostname.split('.').slice(1).join('.') !==
      new URL(binding.pool_origin).hostname.split('.').slice(1).join('.')
  )
    throw new Error('Restoration requires a matching source and retained Quorum pool');
  return {
    retry,
    fingerprint,
    binding: {
      ...binding,
      worker_digest: destination.worker_digest,
      pool_origin: destination.pool_origin,
      pool_settings: destination.pool_settings,
    },
  };
}

// A ZIP-only deployment already points at the destination. Resolve the
// outgoing worker from verified history, never from a caller-supplied URL.
// The initial deployment has only one pool.
function zipDrainSource({ current, previous }, record, target, intent = false) {
  if (record.restore_source) throw new Error('Verify a pool restoration with the restore stage');
  if (record.from === 'initial') return workerSnapshot(record);
  const retained = [current, previous].find((entry) => entry?.sha256 === record.from);
  const source = record.zip_source ?? retained;
  if (
    !source ||
    (retained &&
      record.zip_source &&
      !isDeepStrictEqual(workerSnapshot(retained), record.zip_source)) ||
    (source.pool_origin === record.pool_origin && source.worker_digest !== record.worker_digest) ||
    (!intent &&
      source.pool_settings &&
      target.pool_settings &&
      source.pool_settings.route_sha256 !== target.pool_settings.route_sha256)
  )
    throw new Error('Missing or inconsistent Quorum ZIP drain source');
  return workerSnapshot(source);
}

// Older ZIP rollbacks could displace the only record of a partially
// submitted forward release. Restore just its worker on the exact rollback.
async function reconcileRollback(journal, target, from, pins) {
  const { state, version, readVersion, save } = journal;
  // The history stage always starts from the live version. Only reconcile
  // receives an independent approval and can write or replay a repair.
  const journalVersion = pins?.journal_version ?? version;
  const replay = version !== journalVersion;
  if (
    !isVersion(version) ||
    version < journalVersion ||
    (replay && !(state.pending ?? state.current)?.zip_source)
  )
    throw new Error('Stale Quorum journal reconciliation');

  const snapshot = await readVersion(journalVersion);
  if (pins && snapshot.sha256 !== pins.journal_sha256)
    throw new Error('Unapproved Quorum journal version or content');
  const legacy = snapshot.state;
  const field = legacy.pending ? 'pending' : 'current';
  const record = legacy[field];
  if (
    !record?.rollback ||
    record.restore_source ||
    record.zip_source ||
    record.from !== from ||
    !matches(record, target) ||
    legacy.previous?.sha256 === from ||
    legacy.current.sha256 === from
  )
    throw new Error('Expected a legacy ZIP rollback with a missing source');

  const history = await rollbackHistory(journal, snapshot, replay);
  const selected = {
    source_version: history.source.version,
    source_sha256: history.source.sha256,
    journal_version: snapshot.version,
    journal_sha256: snapshot.sha256,
    history_sha256: history.historyHash,
  };
  if (
    pins &&
    (pins.source_version !== selected.source_version ||
      pins.source_sha256 !== selected.source_sha256)
  )
    throw new Error('Unapproved Quorum journal source version or content');
  const before = history.source.state;
  const source = before.pending;
  if (
    !source ||
    source.rollback ||
    source.sha256 !== from ||
    !before.current ||
    !matches(before.current, record) ||
    !isDeepStrictEqual(before.previous, legacy.previous) ||
    (legacy.pending && !isDeepStrictEqual(before.current, legacy.current))
  )
    throw new Error('Inconsistent displaced Quorum release');

  const repaired = { ...record, zip_source: workerSnapshot(source) };
  const next = { ...legacy, [field]: repaired };
  validateState(next, legacy.scope);
  if (replay && !isDeepStrictEqual(state, next))
    throw new Error('Stale Quorum journal reconciliation');
  const drainSource = zipDrainSource(next, repaired, target);
  const replacedAttempts = verifyCheckpoints(history, record);
  if (pins && pins.history_sha256 !== selected.history_sha256)
    throw new Error('Unapproved Quorum journal history digest');
  return {
    drainSource,
    replacedAttempts,
    supersede: source.operations,
    resume: record.operations,
    completed: !legacy.pending,
    async complete() {
      if (pins && !replay) {
        await journal.verifyInventory();
        await save(next);
      }
      const evidence = {
        from,
        pending: !!legacy.pending,
        versionsChecked: history.versionsChecked,
      };
      return journal.receipt(
        pins
          ? { reconciled: true, ...evidence, ...selected }
          : { historyVerified: true, ...evidence, reconciliation: selected },
      );
    },
  };
}

// Unlike a rollback preview, a post-deployment check addresses only the
// committed head. Never return a journal writer or a recovery plan.
export async function currentQuorumRelease({
  binding,
  credential,
  journalTransport,
  anchor,
  target,
}) {
  const journal = await openJournal(binding, credential, journalTransport, anchor, false);
  const { current, pending } = journal.state;
  if (!anchor || pending || !current?.pool_settings || !matches(current, target))
    throw new Error('Expected the committed Quorum release');
  const receipt = await journal.receipt(current);
  if (!isDeepStrictEqual(receipt.journal_anchor, anchor))
    throw new Error('Expected the current Quorum journal anchor');
  return { operations: current.operations, verifyVersion: journal.verifyVersion };
}

export const planApplicationRelease = (options) => planRelease(options, false);
// Intent rollback uses only the verified predecessor. The lifecycle stage
// is read-only and can only address a fully committed current candidate.
export function planIntentRelease({ stage = 'applications', ...options }) {
  if (!['applications', 'lifecycle', 'rollback'].includes(stage))
    throw new Error('Invalid intent operation');
  return planRelease({ ...options, stage }, true);
}
async function planRelease(
  { binding, credential, journalTransport, stage, target, from, reconciliation, anchor },
  intent,
) {
  const pins = stage === 'reconcile' ? reconciliationApproval(reconciliation) : undefined;
  const journal = await openJournal(
    binding,
    credential,
    journalTransport,
    approvedAnchor(anchor),
    intent,
  );
  if (stage === 'history' || pins) return reconcileRollback(journal, target, from, pins);
  const { state, save, verifyVersion } = journal;
  const { current, previous, pending } = state;
  if (intent && stage === 'lifecycle') {
    if (pending || !matches(current, target) || current.sha256 !== from)
      throw new Error('Expected the current verified intent release');
    return { verifyVersion, resume: current.operations, complete: () => journal.receipt(current) };
  }
  const restoration =
    stage === 'restore' ? restorationTarget(state, binding, target, from) : undefined;
  if (restoration) {
    target = {
      ...target,
      pool_origin: restoration.binding.pool_origin,
      pool_settings: restoration.binding.pool_settings,
      restore_source: restoration.fingerprint,
    };
    stage = restoration.retry ? 'recover' : 'rollback';
  } else if (pending?.restore_source) {
    throw new Error('Resume the pending Quorum pool restoration');
  }
  const zip = !restoration && (stage === 'recover' || stage === 'rollback');
  const replay =
    !pending &&
    matches(current, target) &&
    current.from === from &&
    (stage === 'recover' || current.rollback === (stage === 'rollback'));
  if (replay) {
    // The final receipt may have been committed just before the runner died.
    return {
      restoration,
      verifyVersion,
      completed: true,
      drainSource: zip ? zipDrainSource(state, current, target, intent) : undefined,
      resume: current.operations,
      checkpoint: async () => {
        throw new Error('Completed release no longer verifies');
      },
      complete: () => journal.receipt(current),
    };
  }

  let resume, supersede;
  let rollback = stage === 'rollback';
  if (stage === 'recover' || (intent && pending && (!rollback || pending.rollback))) {
    if (intent && pending.rollback !== rollback)
      throw new Error('Resume the exact intent release operation');
    if (!matches(pending, target) || pending.from !== from)
      throw new Error('Recovery requires the exact pending release and source');
    resume = pending.operations;
    rollback = pending.rollback;
  } else if (rollback) {
    // A partial update never displaced the last fully verified release.
    const destination = pending ? current : previous;
    if (pending?.rollback || (pending ?? current)?.sha256 !== from || !matches(destination, target))
      throw new Error('Rollback requires the approved source and last verified release');
    supersede = pending?.operations;
  } else if (
    stage !== 'applications' ||
    pending ||
    from !== (current?.sha256 ?? 'initial') ||
    current?.sha256 === target.sha256 ||
    previous?.sha256 === target.sha256
  ) {
    throw new Error('Expected a new Quorum release from the verified baseline');
  }

  const attempt = { ...target, from, rollback };
  // Replacing a partially deployed release removes its only journal entry.
  // Preserve the worker, without copying operations or nesting history.
  if (zip && rollback && pending) {
    if (stage === 'rollback' && !pending.rollback) attempt.zip_source = workerSnapshot(pending);
    else if (pending.zip_source) attempt.zip_source = pending.zip_source;
  }
  return {
    drainSource: zip
      ? zipDrainSource(state, attempt, target, intent)
      : intent && current
        ? workerSnapshot(current)
        : undefined,
    restoration,
    verifyVersion,
    verifyInventory: journal.verifyInventory,
    resume,
    supersede,
    checkpoint: (operations) => save({ ...state, pending: { ...attempt, operations } }),
    async complete(operations) {
      const receipt = { ...attempt, operations };
      await save({
        ...state,
        current: receipt,
        previous: matches(current, target) ? previous : current,
        pending: null,
      });
      return journal.receipt(receipt);
    },
  };
}
