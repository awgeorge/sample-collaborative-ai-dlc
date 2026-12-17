import { BlockBlobClient } from '@azure/storage-blob';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isQuorumPoolOrigin } from '../lambda/shared/platform/azure/quorum-configuration.js';
import { releaseGroup } from './azure-release-identity.mjs';
import { validateOperations } from './deploy-azure-functions.mjs';

const isHash = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const maxJournalBytes = 16384;
const strongETag = (value) => typeof value === 'string' && /^"[^"\s]+"$/.test(value);

export function journalTarget(binding) {
  releaseGroup(binding);
  const url =
    'https://' + binding.prefix + 'objects.blob.core.windows.net/quorum-releases/applications.json';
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

function validateRecord(record, complete) {
  validateWorker(record);
  const restore = record.restore_source !== undefined;
  const zip = record.zip_source !== undefined;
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
  validateOperations(record.operations, complete);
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
  if (current !== null) validateRecord(current, true);
  if (previous !== null) {
    validateRecord(previous, true);
    if (!current || previous.sha256 === current.sha256)
      throw new Error('Invalid Quorum release history');
  }
  if (pending !== null) {
    validateRecord(pending, false);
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
  return state;
}

// This blob is the serialization point even across runners. A write that
// loses its response or races another runner must halt before another POST.
async function openJournal(binding, credential, httpClient) {
  const scope = (binding.tenant_id + releaseGroup(binding)).toLowerCase();
  const blob = new BlockBlobClient(journalTarget(binding), credential, {
    httpClient,
    retryOptions: { maxTries: 1, tryTimeoutInMs: 15000 },
    redirectOptions: { allowCrossOriginRedirects: false },
  });
  let response;
  try {
    response = await blob.download(0, undefined, {
      maxRetryRequests: 0,
      abortSignal: AbortSignal.timeout(30000),
    });
  } catch (error) {
    if (error.statusCode !== 404 || error.code !== 'BlobNotFound') throw error;
  }
  let etag = response?.etag;
  const state = response
    ? await readJournal(response, scope)
    : { version: 1, scope, current: null, previous: null, pending: null };
  async function save(next) {
    validateState(next, scope);
    const bytes = Buffer.from(JSON.stringify(next));
    if (bytes.length > maxJournalBytes) throw new Error('Oversized Quorum journal');
    const result = await blob.uploadData(bytes, {
      abortSignal: AbortSignal.timeout(30000),
      conditions: etag ? { ifMatch: etag } : { ifNoneMatch: '*' },
      blobHTTPHeaders: { blobContentType: 'application/json' },
    });
    if (!strongETag(result.etag) || result.etag === etag)
      throw new Error('Missing Quorum journal version');
    etag = result.etag;
  }
  async function verifyVersion() {
    const live = await blob.getProperties({ abortSignal: AbortSignal.timeout(30000) });
    if (live.etag !== etag) throw new Error('Quorum release changed during verification');
  }
  return { state, save, verifyVersion };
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
function zipDrainSource({ current, previous }, record) {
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
    (source.pool_settings &&
      record.pool_settings &&
      source.pool_settings.route_sha256 !== record.pool_settings.route_sha256)
  )
    throw new Error('Missing or inconsistent Quorum ZIP drain source');
  return workerSnapshot(source);
}

export async function planApplicationRelease({
  binding,
  credential,
  journalTransport,
  stage,
  target,
  from,
}) {
  const { state, save, verifyVersion } = await openJournal(binding, credential, journalTransport);
  const { current, previous, pending } = state;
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
      drainSource: zip ? zipDrainSource(state, current) : undefined,
      resume: current.operations,
      checkpoint: async () => {
        throw new Error('Completed release no longer verifies');
      },
      async complete() {
        await verifyVersion();
        return current;
      },
    };
  }

  let resume, supersede;
  let rollback = stage === 'rollback';
  if (stage === 'recover') {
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
    if (stage === 'rollback') attempt.zip_source = workerSnapshot(pending);
    else if (pending.zip_source) attempt.zip_source = pending.zip_source;
  }
  return {
    drainSource: zip ? zipDrainSource(state, attempt) : undefined,
    restoration,
    verifyVersion,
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
      return receipt;
    },
  };
}
