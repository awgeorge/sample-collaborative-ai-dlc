import { unobserved } from '../shared/platform/telemetry.js';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createAzureGrantKeys, keyReference } from '../shared/platform/azure/grants.js';
import { isSessionPoolOrigin } from '../shared/platform/azure/quorum-configuration.js';
import { canonicalJson } from '../shared/workflow-checkpoint.js';
import { planProjectionOptions } from '../shared/intent-projection.js';
import { issueGatewayGrant, gatewayPolicyDigest } from '../shared/gateway-grant.js';
import { requireFields, requireIdentifier } from '../shared/platform/contracts.js';
import { readHttpJson } from '../shared/platform/http.js';
import {
  intentEndpoints,
  intentSessionProof,
  intentSessionLimit,
} from '../shared/platform/intent-session.js';
import {
  checkContent,
  mergeIntentWorkspace,
  validateCheckpoint,
} from '../shared/platform/intent-checkpoint.js';
import { isPinnedCopilotModel } from '../shared/platform/quorum-model.js';
import { hasDirectMcpServers } from '../shared/runtime-mcp-policy.js';
import { intentRoute } from './intent-client.js';
import { createGitHubDelivery } from '../shared/platform/intent-github-delivery.js';
import { verifyCheckResult, UnsupportedCheck } from '../shared/platform/intent-checks.js';
import { checkProject, createGitHubObjects } from '../shared/platform/intent-github-objects.js';
import { UnsupportedGitHubSnapshot } from '../shared/platform/intent-github.js';

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
class InvalidEvidence extends Error {}
function ensure(condition) {
  if (!condition) throw new InvalidEvidence('Invalid intent worker evidence');
}

const laneScope = (stage) =>
  stage.unitSlug ? { unitSlug: stage.unitSlug, sectionIndex: stage.sectionIndex } : {};

// Only the stage command's pinned inputs cross the pool boundary. The
// worker reads answers and current process state through the signed store.
function command(
  {
    meta,
    dispatch,
    validationGateId,
    approvalGuidance,
    hostedGitHub,
    workspaceMode,
    workspaceRepos,
    issueFiles,
    answerFiles,
  },
  copilot,
) {
  ensure(meta.agentCli === (copilot ? 'copilot' : 'codex'));
  if (copilot)
    ensure(
      isPinnedCopilotModel(meta.cliModels?.copilot) && !hasDirectMcpServers(meta.mcpServersByTier),
    );
  ensure(!meta.sparseCheckout);
  if (meta.attachments?.length || issueFiles?.length) {
    ensure(
      copilot &&
        issueFiles?.length === meta.attachments?.length &&
        issueFiles.every((file, i) =>
          ['attachmentId', 'filename', 'mimeType', 'size'].every(
            (key) => file[key] === meta.attachments[i][key],
          ),
        ),
    );
  }
  if (answerFiles?.length) ensure(copilot && answerFiles.every((file) => file.humanTaskId));
  const payload = {
    ...planProjectionOptions(meta, {}),
    ...dispatch.ownership,
    attachments: [...(issueFiles ?? []), ...(answerFiles ?? [])],
    stageId: dispatch.stage.stageId,
    ...(hostedGitHub && { hostedGitHub: true }),
    ...(copilot && hostedGitHub && workspaceMode && { workspaceMode, workspaceRepos }),
    ...laneScope(dispatch.stage),
    requestedCli: meta.agentCli,
    resumeFrom: dispatch.resumeHumanTaskId,
    validationRound: dispatch.validationRound,
    retry: dispatch.retry,
    validationGateId,
    approvalGuidance,
  };
  for (const key of [
    'projectId',
    'intentId',
    'executionId',
    'workflowId',
    'workflowVersion',
    'aidlcRepoRef',
    'methodologyPins',
    'methodologyRelease',
    'cliModels',
    'tierModels',
    'conversationLanguage',
    'mcpServersByTier',
    'customRules',
    'repos',
    'branch',
    'baseBranch',
    'baseBranches',
    'gitProvider',
    'repoProviders',
    'laneSyncPolicy',
    ...(!copilot ? ['credentialBinding'] : []),
  ])
    if (meta[key] != null) payload[key] = meta[key];
  try {
    checkContent(Buffer.from(JSON.stringify(payload)));
  } catch {
    throw new InvalidEvidence();
  }
  return payload;
}

function evidence(value, dispatchId) {
  try {
    requireFields(value, ['dispatchId', 'state', 'checkpoint', 'result']);
    ensure(value.dispatchId === dispatchId && value.state === 'COMPLETE');
    const { checkpoint, result } = value;
    validateCheckpoint(checkpoint, dispatchId);
    requireFields(result, [
      'stageInstanceId',
      'stageCallbackId',
      'state',
      'reviewVerdict',
      'ensembleEvidence',
      'changedInputs',
    ]);
    checkContent(Buffer.from(JSON.stringify(result)));
    ensure(result.stageInstanceId === checkpoint.stageInstanceId);
    return value;
  } catch {
    throw new InvalidEvidence();
  }
}

async function readSaved(blobs, scope, ref, dispatchId) {
  const bytes = await blobs.get(scope, ref.ref, { maxBytes: intentSessionLimit });
  ensure(bytes.length === ref.bytes && hash(bytes) === ref.sha256);
  return evidence(JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(bytes)), dispatchId);
}

// The callable is used by the durable activity. Only the separate timer
// holds leases and does network I/O. No bearer enters SQL or Durable history.
export function createAzureIntentDispatcher({
  platform,
  taskHub,
  poolOrigin,
  credential,
  keyId,
  engineEndpoint,
  modelEndpoint,
  copilotEndpoint,
  mcpEndpoint,
  runtimeVersion,
  fetcher = fetch,
  sign,
  githubAccess,
  blobs = platform.blobs,
  telemetry = unobserved,
}) {
  const route = intentRoute(taskHub);
  const workers = platform.controllerActivities.intentWorkflow?.workers;
  const { grants } = platform;
  const key = keyReference(keyId);
  const endpoints = intentEndpoints({
    engineEndpoint,
    modelEndpoint,
    copilotEndpoint,
    mcpEndpoint,
  });
  if (
    !isSessionPoolOrigin(poolOrigin) ||
    Object.values(endpoints).some((endpoint) => new URL(endpoint).origin === poolOrigin) ||
    keyId !== key.origin + '/keys/' + key.name + '/' + key.version ||
    !credential?.getToken ||
    !workers ||
    !grants?.retireGrant ||
    !grants.isRetired ||
    !blobs?.get ||
    !blobs.put ||
    !blobs.describe
  )
    throw new TypeError(
      'A dedicated intent pool, engine endpoint, controller identity and checkpoint store are required',
    );
  requireIdentifier(runtimeVersion, 'runtimeVersion');
  const signer = sign ?? createAzureGrantKeys({ keyId, credential }).sign;
  const profile = hash(
    canonicalJson({
      route,
      poolOrigin,
      ...endpoints,
      keyId,
      runtimeVersion,
      binding: platform.binding,
    }),
  );

  async function post(job, operation, input, beforeSend) {
    const signal = AbortSignal.timeout(20000);
    const access = await credential.getToken('https://dynamicsessions.io/.default', {
      abortSignal: signal,
    });
    if (!access?.token) throw new Error('Session pool unavailable');
    const stop = operation === 'stop';
    const url = new URL(
      stop ? '/.management/stopSession?api-version=2025-02-02-preview' : '/intent/' + operation,
      poolOrigin,
    );
    url.searchParams.set('identifier', job.sessionId);
    const headers = { Authorization: 'Bearer ' + access.token };
    const body = input && Buffer.from(JSON.stringify(input));
    if (body) {
      ensure(body.length <= intentSessionLimit);
      const signature = await signer(intentSessionProof(operation, job.challenge, body), {
        abortSignal: signal,
      });
      headers['Content-Type'] = 'application/json';
      headers['X-Intent-Signature'] = Buffer.from(signature).toString('base64url');
    }
    signal.throwIfAborted();
    if (beforeSend && !(await beforeSend())) return null;
    const response = await fetcher(url.href, {
      method: 'POST',
      signal,
      cache: 'no-store',
      redirect: 'error',
      headers,
      body,
    });
    if (stop || response.status !== 200) {
      await response.body?.cancel();
      if (stop && response.ok) return;
      if (!stop && [400, 403, 409].includes(response.status)) throw new InvalidEvidence();
      throw new Error('Session pool unavailable');
    }
    return readHttpJson(response, operation === 'result' ? intentSessionLimit : 2048);
  }

  function verifyProbe(probe) {
    ensure(
      probe.runtimeVersion === runtimeVersion &&
        Object.entries(endpoints).every(([name, value]) => probe[name] === value) &&
        /^[a-f0-9]{64}$/.test(probe.challenge),
    );
  }

  // A read-only rerun may allocate another disposable verifier after an
  // ambiguous transport failure. Never reuse a model session or issue a grant.
  async function checkRepository(task, project, beforeSend) {
    const job = { sessionId: randomUUID() };
    ensure(task.workerProfile === profile);
    try {
      const probe = await post(job, 'challenge');
      verifyProbe(probe);
      const { sources, tree, diff, lockSha256 } = project;
      const response = await post(
        { ...job, challenge: probe.challenge },
        'check',
        {
          dispatchId: task.checkId,
          runtimeVersion,
          profile: task.binding.checks,
          deadline: Date.now() + 30000,
          sources,
        },
        async () => {
          await beforeSend();
          return true;
        },
      );
      requireFields(response, ['dispatchId', 'runtimeVersion', 'result', 'lockSha256']);
      ensure(response.lockSha256 === lockSha256);
      ensure(response.dispatchId === task.checkId && response.runtimeVersion === runtimeVersion);
      return {
        checkId: task.checkId,
        runtimeVersion,
        tree,
        diff,
        ...(lockSha256 && { lockSha256 }),
        result: verifyCheckResult(response.result),
      };
    } catch (error) {
      if (
        error instanceof InvalidEvidence ||
        error.code === 'UNSUPPORTED_FIELD' ||
        error.code === 'INVALID_INPUT'
      )
        throw new UnsupportedCheck();
      throw error;
    } finally {
      await post(job, 'stop');
    }
  }

  async function start(ticket, context) {
    const { job, dispatch, checkpoint: prior } = context;
    const payload = command(context, Boolean(copilotEndpoint));
    let checkpoint;
    if (prior) {
      ({ checkpoint } = await readSaved(blobs, job.scope, prior, prior.dispatchId));
      ensure(
        checkpoint.stageInstanceId === prior.stageInstanceId &&
          checkpoint.cli === prior.cli &&
          checkpoint.cliSessionId === prior.cliSessionId,
      );
    }
    // A lost challenge may already have allocated the session. A job
    // cancelled before this point has nothing in the pool to stop.
    const probe = await post(job, 'challenge', undefined, async () => {
      const marked = await workers.prepare(ticket, { probe: true });
      return marked.job.state === 'queued';
    });
    if (!probe) return true;
    verifyProbe(probe);
    const now = Date.parse(job.issuedAt);
    const grant = await issueGatewayGrant(
      {
        mode: 'stage',
        projectId: job.scope.projectId,
        intentId: job.executionId,
        executionId: job.executionId,
        stageId: job.stageId,
        ...laneScope(dispatch.stage),
        stageCallbackId: job.callback,
        orchestratorRunId: job.scope.orchestratorRunId,
        policyDigest: gatewayPolicyDigest(dispatch.stage.policy),
      },
      {
        keyId,
        sign: (bytes) => signer(bytes, { abortSignal: AbortSignal.timeout(10000) }),
        randomId: () => job.grantId,
        now: () => now,
        ttlSeconds: Math.floor((Date.parse(job.deadline) - now) / 1000),
      },
    );
    const claim = copilotEndpoint ? randomBytes(32).toString('hex') : undefined;
    const input = {
      claim,
      dispatchId: dispatch.idempotencyKey,
      grant,
      deadline: Math.floor(Date.parse(job.deadline) / 1000) * 1000,
      runtimeVersion,
      ...endpoints,
      payload,
      checkpoint,
      sourceId: prior?.dispatchId,
    };
    // Recheck ownership after the external reads. From here on even a
    // completely lost start response only permits polling the same session.
    const { challenge } = probe;
    const ack = await post({ ...job, challenge }, 'start', input, async () => {
      const marked = await workers.prepare(ticket, {
        challenge,
        ...(claim ? { claimHash: hash(claim) } : {}),
      });
      return marked.job.state === 'sent';
    });
    if (!ack) return true;
    ensure(ack.dispatchId === input.dispatchId && ack.state === 'RUNNING');
    return false;
  }

  async function collect(ticket, { job, dispatch }) {
    const dispatchId = dispatch.idempotencyKey;
    let ref;
    if (job.reservation)
      ref = await blobs.describe(job.scope, { objectId: job.objectId, ...job.reservation });
    if (!ref) {
      const value = await post(job, 'result', { dispatchId });
      ensure(value.dispatchId === dispatchId);
      if (value.state === 'RUNNING') return false;
      evidence(value, dispatchId);
      const bytes = Buffer.from(JSON.stringify(value));
      const reserved = await workers.reserve(ticket, { sha256: hash(bytes), bytes: bytes.length });
      if (reserved.job.state === 'stopping') return true;
      ref = await blobs.put(job.scope, bytes, { objectId: job.objectId });
    }
    const { checkpoint, result } = await readSaved(blobs, job.scope, ref, dispatchId);
    const { stageInstanceId, cli, cliSessionId } = checkpoint;
    ensure(
      stageInstanceId === dispatch.stage.stageInstanceId && result.stageCallbackId === job.callback,
    );
    await workers.complete(ticket, result, {
      ...ref,
      dispatchId,
      stageInstanceId,
      cli,
      cliSessionId,
    });
    return true;
  }

  async function processJob(ticket) {
    const context = await workers.prepare(ticket);
    const { job } = context;
    if (job.state === 'stopping') return true;
    const issuedAt = Math.floor(Date.parse(job.issuedAt) / 1000);
    try {
      ensure(
        !(await grants.isRetired({ grantId: job.grantId, executionId: job.executionId, issuedAt })),
      );
      return job.state === 'queued' ? await start(ticket, context) : await collect(ticket, context);
    } catch (error) {
      if (
        !(error instanceof InvalidEvidence) &&
        ![
          'BLOB_REFERENCE_UNAVAILABLE',
          'BLOB_INTEGRITY_FAILED',
          'BLOB_CONFLICT',
          'INVALID_BLOB_REFERENCE',
          'BLOB_SIZE_LIMIT',
        ].includes(error.code)
      )
        throw error;
      await workers.prepare(ticket, { failed: true });
      return true;
    }
  }

  async function reconcile() {
    const ticket = await telemetry.run('intent.claim', () => workers.claim(profile));
    if (!ticket) return 'idle';
    return telemetry.run('intent.worker', () => reconcileTicket(ticket), {
      parent: ticket.traceparent,
    });
  }

  async function reconcileTicket(ticket) {
    let stopped = false;
    try {
      if (!(await processJob(ticket))) return 'pending';
      const { job } = await workers.prepare(ticket);
      const { grantId, executionId, stageId, callback: stageCallbackId } = job;
      const cleanup = await Promise.allSettled([
        grants.retireGrant({ grantId, executionId, stageId, stageCallbackId }),
        job.probed ? post(job, 'stop') : undefined,
      ]);
      stopped = cleanup.every((r) => r.status === 'fulfilled');
      return stopped ? 'stopped' : 'retry';
    } catch {
      // The timer retries against the durable job, never a captured request.
      return 'retry';
    } finally {
      await workers.release(ticket, stopped);
    }
  }

  // Run outside the SQL lock. Retries address the same immutable object.
  // Workspace integration alone cannot attest to a repository merge.
  async function integrate({ scope, base, head, lane, dispatchId, repos, hostedGitHub }) {
    if (scope.route !== route || (repos.length && !(hostedGitHub && githubAccess)))
      return { ok: false };
    const load = async (ref) => (await readSaved(blobs, scope, ref, ref.dispatchId)).checkpoint;
    let checkpoint;
    try {
      const original = await load(base);
      const current = head.dispatchId === base.dispatchId ? original : await load(head);
      const branch = await load(lane);
      try {
        checkpoint = mergeIntentWorkspace({
          base: original,
          head: current,
          lane: branch,
          dispatchId,
        });
      } catch {
        return { ok: false };
      }
    } catch (error) {
      if (error instanceof InvalidEvidence || error.code === 'BLOB_INTEGRITY_FAILED')
        return { ok: false };
      throw error;
    }
    return {
      ok: true,
      checkpoint: await saveWorkspace(scope, checkpoint),
      integrationResults: [],
    };
  }

  async function saveWorkspace(scope, checkpoint) {
    const { stageInstanceId, dispatchId } = checkpoint;
    try {
      validateCheckpoint(checkpoint, dispatchId);
    } catch {
      throw new UnsupportedGitHubSnapshot();
    }
    const bytes = Buffer.from(
      JSON.stringify({
        dispatchId,
        state: 'COMPLETE',
        checkpoint,
        result: { stageInstanceId, state: 'SUCCEEDED' },
      }),
    );
    const objectId = [
      dispatchId.slice(0, 8),
      dispatchId.slice(8, 12),
      dispatchId.slice(12, 16),
      dispatchId.slice(16, 20),
      dispatchId.slice(20, 32),
    ].join('-');
    const ref = await blobs.put(scope, bytes, { objectId });
    return { ...ref, dispatchId, stageInstanceId, cli: null, cliSessionId: null };
  }

  const objects = githubAccess && createGitHubObjects(githubAccess);
  async function repository(task, beforeWrite) {
    const { scope, kind, bindings, binding, lane } = task;
    ensure(scope.route === route && objects);
    const { projectId } = scope;
    const load = async (ref) => (await readSaved(blobs, scope, ref, ref.dispatchId)).checkpoint;
    if (kind === 'pin') {
      const pins = [];
      for (const b of bindings) pins.push(await objects.pin(projectId, b));
      return pins;
    }
    if (kind === 'checkout') {
      const entries = await objects.checkout(projectId, bindings, task.pins);
      for (const b of bindings) if (b.checks) checkProject(b, bindings.length > 1, { entries });
      return saveWorkspace(scope, {
        version: 1,
        dispatchId: task.key,
        stageInstanceId: 'github-source',
        cli: null,
        cliSessionId: null,
        entries,
      });
    }
    if (kind === 'check') {
      const project = checkProject(
        binding,
        bindings.length > 1,
        await load(task.checkpoint),
        await load(task.seed),
      );
      return checkRepository(task, project, beforeWrite);
    }
    if (kind === 'prepare')
      return objects.prepare({
        ...task,
        projectId,
        seed: await load(task.seed),
        checkpoint: await load(task.checkpoint),
        ...(lane && { lane: { ...lane, checkpoint: await load(lane.checkpoint) } }),
      });
    if (kind === 'publish') return objects.publish(projectId, binding, task.result, beforeWrite);
    ensure(kind === 'verify' && task.prepared.length === bindings.length);
    const verified = [];
    for (const [index, b] of bindings.entries())
      verified.push(await objects.verify(projectId, b, task.prepared[index]));
    return verified;
  }

  const dispatch = (input) => {
    if (input.scope.route !== route) throw new TypeError('Intent route changed');
    return workers.accept(input, profile);
  };
  const delivery = githubAccess && createGitHubDelivery(githubAccess);
  const reconcileDelivery = () =>
    platform.controllerActivities.intentWorkflow.reconcileDelivery(route, delivery, telemetry);
  return Object.assign(dispatch, {
    queues: {
      workers: () => workers.pending(profile),
      ...(objects && {
        github: () => platform.controllerActivities.intentWorkflow.pendingDelivery(route),
      }),
    },
    reconcile,
    route,
    integrate,
    ...(objects && { repository, reconcileDelivery }),
  });
}
