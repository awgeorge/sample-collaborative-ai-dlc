import { forwardedCredentials, isolationReply } from './worker-isolation.js';
import { runIntentChecks } from './intent-check.js';
import {
  supportedCheckProfile,
  checkSources,
  checkInputLimit,
} from '../shared/platform/intent-checks.js';
import { prepareIssueFiles } from './intent-attachments.js';
import { randomBytes, verify } from 'node:crypto';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { mkdtemp, rm } from 'node:fs/promises';
import { join, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { requireFields, requireIdentifier } from '../shared/platform/contracts.js';
import { readHttpBytes } from '../shared/platform/http.js';
import {
  intentEndpoints,
  intentSessionLimit,
  intentSessionProof,
} from '../shared/platform/intent-session.js';
import { checkContent } from '../shared/platform/intent-checkpoint.js';
import { verifyGatewayGrant } from '../shared/gateway-grant.js';
import { captureIntentCheckpoint, restoreIntentCheckpoint } from './intent-checkpoint.js';
import { getDriver } from './cli/drivers.js';
import { createGatewayBackend } from './cli/backend-adapters.js';
import { createCredentialSession } from './credential-session.js';
import { createCopilotCredentialSession } from './cli/copilot-credentials.js';
import { createIntentCopilotClient } from './cli/intent-copilot-lease.js';
import { governedCopilot } from './cli/governed-copilot.js';
import { prepareCopilotConversation } from './cli/copilot-store.js';
import { isPinnedCopilotModel } from '../shared/platform/quorum-model.js';
import { gatewayOnlyMcp, hasDirectMcpServers } from '../shared/runtime-mcp-policy.js';
import { findCodexRollout } from './cli/codex-store.js';
import { runWithGatewayGrant } from './mcp/gateway-context.js';
import { createHttpEngineDataInvoke } from './engine-data-http.js';
import {
  createRemoteProcessStore,
  createRemoteGraphAccess,
  createRemoteCatalog,
  createRemoteBlobs,
} from './engine-data-client.js';

const invalid = () => new Error('Invalid isolated stage');
const executeStage = async (payload, deps) => {
  if (!gatewayOnlyMcp()) throw invalid();
  const { runStage } = await import('./commands/run-stage.js');
  const { materializeStage, renderRulesDoc } = await import('./stage-materializer.js');
  return runStage(payload, {
    ...deps,
    materializeStage,
    renderRulesDoc,
    mcpEntry: fileURLToPath(new URL('./mcp/index.js', import.meta.url)),
  });
};

async function checkConversation({ cli, cliSessionId, entries }, directory) {
  if (!cliSessionId) return;
  // Only the validated rollout store is portable. Never export CODEX_HOME.
  if (cli !== 'codex') throw invalid();
  const rollout = await findCodexRollout({ homeDir: directory, threadId: cliSessionId });
  const files = entries.filter(
    ([name, kind]) => name.startsWith('conversation/') && kind !== 'dir',
  );
  if (
    !rollout.ok ||
    rollout.truncated ||
    files.length !== 1 ||
    files[0][0] !== 'conversation/sessions/' + rollout.relativePath ||
    files[0][1] !== 'file'
  )
    throw invalid();
}

async function codexRuntime({ input, paths, directory, prepareRuntime, signal }) {
  const { grant, payload, modelEndpoint } = input;
  if (payload.resumeFrom) await checkConversation(input.checkpoint, paths.conversationDir);
  const backend = createGatewayBackend({ endpoint: modelEndpoint });
  const runtime = await prepareRuntime({ payload, grant, signal, ...paths });
  try {
    if (
      typeof runtime.token !== 'string' ||
      !runtime.token.trim() ||
      !Number.isSafeInteger(runtime.expiresAt) ||
      runtime.expiresAt <= Date.now() ||
      runtime.expiresAt > input.deadline
    )
      throw invalid();
    return {
      expiresAt: runtime.expiresAt,
      secrets: [grant, runtime.token, ...(runtime.secrets ?? [])],
      env: {
        V2_CODEX_STORE_DIR: paths.conversationDir,
        V2_CODEX_HOME_ROOT: join(directory, 'cli'),
      },
      credentialEnvironment: { AIDLC_GATEWAY_TOKEN: runtime.token },
      deps: {
        availableClis: ['codex'],
        credentialBindings: runtime.credentialBindings,
        missingCredentialBindings: runtime.missingCredentialBindings,
        backend,
        getDriver: (cli) => getDriver(cli, { backend }),
      },
      dispose: () => runtime.dispose?.(),
    };
  } catch (error) {
    await runtime.dispose?.();
    throw error;
  }
}

async function copilotRuntime({ input, paths, directory, command, redeem, signal }) {
  const { grant, claim, deadline, payload } = input;
  const model = payload.cliModels.copilot;
  const lease = await redeem({ grant, claim, deadline, signal });
  const session = await createCopilotCredentialSession({
    lease,
    root: directory,
    pathValue: '/usr/local/bin:/usr/bin:/bin',
  });
  try {
    signal.addEventListener('abort', () => session.cancel(), { once: true });
    signal.throwIfAborted();
    const secrets = [grant, claim, lease.material.value];
    const conversation = await prepareCopilotConversation({
      ...paths,
      home: session.env.COPILOT_HOME,
      model,
      secrets,
    });
    const driver = governedCopilot({
      command,
      session,
      model,
      sessionId: paths.cliSessionId,
      usageBaseline: conversation.usageBaseline,
      hasFiles: Boolean(payload.attachments?.length),
      workspaceMode: payload.workspaceMode,
      secrets,
    });
    return {
      expiresAt: lease.expiresAt,
      secrets,
      env: {
        AIDLC_INTENT_GATEWAY: 'copilot',
        ...(payload.hostedGitHub &&
          payload.workspaceMode && {
            AIDLC_INTENT_WORKSPACE_MODE: payload.workspaceMode,
            AIDLC_INTENT_WORKSPACE_DIR: paths.workspaceDir,
            AIDLC_INTENT_REPOS: JSON.stringify(payload.workspaceRepos ?? payload.repos),
          }),
      },
      deps: driver.deps,
      async save(row) {
        session.assertAvailable();
        if (row.cli !== 'copilot' || !row.cliSessionId || row.cliSessionId !== driver.observed())
          throw invalid();
        await conversation.save(row.cliSessionId, driver.usage());
      },
      dispose: () => session.release(),
    };
  } catch (error) {
    await session.release();
    throw error;
  }
}

async function run(input, { root, invoke, runtimeFor, execute, signal }) {
  const { grant, dispatchId, payload, checkpoint, sourceId } = input;
  const { stageInstanceId, stageCallbackId, orchestratorRunId, executionId } = payload;
  const remote = { invoke, grant: () => grant };
  const store = createRemoteProcessStore(remote);
  const readStage = async () => {
    const row = await store.getStage(executionId, stageInstanceId);
    if (
      !row ||
      row.stageInstanceId !== stageInstanceId ||
      row.stageId !== payload.stageId ||
      (row.unitSlug ?? null) !== (payload.unitSlug ?? null) ||
      (row.sectionIndex ?? null) !== (payload.sectionIndex ?? null) ||
      row.callbackClosed ||
      row.orchestratorRunId !== orchestratorRunId ||
      row.stageCallbackId !== stageCallbackId
    )
      throw invalid();
    return row;
  };
  const prior = await readStage();
  const meta = await store.getExecution(executionId);
  if (
    meta?.orchestratorRunId !== orchestratorRunId ||
    meta.status !== 'RUNNING' ||
    meta.agentCli !== payload.requestedCli ||
    (input.copilotEndpoint &&
      (!isPinnedCopilotModel(meta.cliModels?.copilot) ||
        meta.cliModels.copilot !== payload.cliModels?.copilot ||
        payload.credentialBinding !== undefined ||
        hasDirectMcpServers(payload.mcpServersByTier)))
  )
    throw invalid();
  const directory = await mkdtemp(join(root, 'intent-'));
  try {
    const paths = await restoreIntentCheckpoint({
      root: directory,
      checkpoint,
      sourceId,
      resume: Boolean(payload.resumeFrom),
      stageInstanceId,
      repos: payload.repos,
      repoProviders: payload.repoProviders,
      gitProvider: payload.gitProvider,
      hostedGitHub: payload.hostedGitHub,
    });
    if (
      payload.resumeFrom &&
      (paths.cli !== prior.cli ||
        paths.cli !== payload.requestedCli ||
        paths.cliSessionId !== prior.cliSessionId)
    )
      throw invalid();
    signal.throwIfAborted();
    const runtime = await runtimeFor({ input, paths, directory, signal });
    let session, references;
    try {
      signal.throwIfAborted();
      const { secrets } = runtime;
      if (payload.attachments?.length) {
        if (!input.copilotEndpoint) throw invalid();
        references = await prepareIssueFiles({
          workspaceDir: paths.workspaceDir,
          attachments: payload.attachments,
          blobs: createRemoteBlobs(remote),
          secrets,
        });
        signal.throwIfAborted();
      }
      const env = {
        AIDLC_MCP_GATEWAY_URL: input.mcpEndpoint,
        RUNTIME_MCP_CREDENTIALS: 'gateway_only',
        ...runtime.env,
        ...(references && {
          AIDLC_INTENT_FILES: 'true',
          AIDLC_INTENT_REFERENCE_DIR: references.dir,
        }),
      };
      session = createCredentialSession({
        env,
        expiresAt: runtime.expiresAt,
        credentialEnvironment: runtime.credentialEnvironment,
      });
      signal.addEventListener('abort', () => session.cancel(), { once: true });
      const outcome = await session.run(() =>
        runWithGatewayGrant(grant, () =>
          execute(
            { ...payload, workspaceDir: paths.workspaceDir },
            {
              store,
              ...createRemoteCatalog(remote),
              openEngineGraph: createRemoteGraphAccess(remote),
              ...runtime.deps,
              ...(references && { materializeAttachments: references.materializeAttachments }),
              // The controller has already supplied a verified tree. Defer
              // publication to the sealed checkpoint and keep write sensors
              // conservative (unknown file provenance scans all paths).
              ...(payload.hostedGitHub && {
                ensureWorkspaceSource: async () => ({ restored: false }),
                commitAndPushAll: async () => ({ ok: true, committed: false, results: [] }),
                syncLaneWithIntent: async () => {
                  throw invalid();
                },
              }),
              env,
              cliTimeoutMs: Math.max(1, runtime.expiresAt - Date.now()),
            },
          ),
        ),
      );
      session.assertAvailable();
      const row = await readStage();
      if (
        row.state !== 'FAILED' &&
        (!outcome?.ok ||
          outcome.stageInstanceId !== stageInstanceId ||
          outcome.state !== row.state ||
          !['SUCCEEDED', 'WAITING_FOR_HUMAN'].includes(row.state))
      )
        throw invalid();
      if (payload.resumeFrom && (row.cli !== prior.cli || row.cliSessionId !== prior.cliSessionId))
        throw invalid();
      await runtime.save?.(row);
      const saved = await captureIntentCheckpoint({
        root: directory,
        dispatchId,
        stageInstanceId,
        cli: row.cli,
        cliSessionId: row.cliSessionId,
        secrets,
        ...(payload.hostedGitHub && { github: { repos: payload.repos, source: checkpoint } }),
      });
      if (!input.copilotEndpoint) await checkConversation(saved, paths.conversationDir);
      session.assertAvailable();
      const result = { stageInstanceId, stageCallbackId, state: row.state };
      for (const field of ['reviewVerdict', 'ensembleEvidence', 'changedInputs'])
        if (outcome?.[field] != null) result[field] = outcome[field];
      checkContent(Buffer.from(JSON.stringify(result)), secrets);
      const response = { state: 'COMPLETE', dispatchId, checkpoint: saved, result };
      if (Buffer.byteLength(JSON.stringify(response)) > intentSessionLimit) throw invalid();
      return response;
    } finally {
      try {
        await session?.release();
      } finally {
        await Promise.all([runtime.dispose?.(), references?.dispose()]);
      }
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

// One process, one isolated session. No pool management client, Blob
// credential, signing capability or controller operations enter the worker.
export function createIntentWorker({
  verificationKey,
  isolation,
  engineEndpoint,
  modelEndpoint,
  copilotEndpoint,
  copilotCommand,
  mcpEndpoint,
  runtimeVersion,
  prepareRuntime,
  root = tmpdir(),
  execute = executeStage,
  fetcher,
}) {
  if (
    verificationKey?.type !== 'public' ||
    verificationKey.asymmetricKeyType !== 'ec' ||
    verificationKey.asymmetricKeyDetails.namedCurve !== 'prime256v1' ||
    (copilotEndpoint !== undefined
      ? prepareRuntime !== undefined || !isAbsolute(copilotCommand ?? '')
      : typeof prepareRuntime !== 'function' || copilotCommand !== undefined)
  )
    throw new TypeError('A pinned P-256 worker key and scoped runtime are required');
  requireIdentifier(runtimeVersion, 'runtimeVersion');
  const endpoints = intentEndpoints({
    engineEndpoint,
    modelEndpoint,
    copilotEndpoint,
    mcpEndpoint,
  });
  const redeem =
    copilotEndpoint && createIntentCopilotClient({ endpoint: copilotEndpoint, fetcher });
  const runtimeFor = redeem
    ? (options) => copilotRuntime({ ...options, command: copilotCommand, redeem })
    : (options) => codexRuntime({ ...options, prepareRuntime });
  const invoke = createHttpEngineDataInvoke({ endpoint: engineEndpoint, fetcher });
  const challenge = randomBytes(32).toString('hex');
  let dispatchId,
    output,
    virgin = true,
    blocked = false;
  return createServer({ requestTimeout: 30000, headersTimeout: 10000 }, async (req, res) => {
    function reply(status, value) {
      res.writeHead(status, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        Connection: 'close',
      });
      res.end(JSON.stringify(value));
    }
    const route = req.url.split('?')[0];
    if (req.method === 'GET' && route === '/health') return reply(204);
    if (req.method !== 'POST') return reply(404);
    if (forwardedCredentials(req.headers)) blocked = true;
    if (blocked) return reply(403);
    if (route === '/intent/isolation') {
      if (!virgin) return reply(409);
      blocked = true;
      return isolationReply(req, reply, isolation);
    }
    // Reserve before reading a signed body, even if it arrives slowly.
    virgin = false;
    if (route === '/intent/challenge')
      return dispatchId ? reply(409) : reply(200, { challenge, runtimeVersion, ...endpoints });
    if (!['/intent/start', '/intent/result', '/intent/check'].includes(route)) return reply(404);
    const operation = route.slice('/intent/'.length);
    try {
      const signature = req.headers['x-intent-signature'];
      if (typeof signature !== 'string' || req.headers['content-type'] !== 'application/json')
        return reply(403);
      const bytes = await readHttpBytes(
        { body: Readable.toWeb(req) },
        operation === 'start'
          ? intentSessionLimit
          : operation === 'check'
            ? checkInputLimit + 1024
            : 256,
      );
      if (
        !verify(
          'sha256',
          intentSessionProof(operation, challenge, bytes),
          verificationKey,
          Buffer.from(signature, 'base64url'),
        )
      )
        return reply(403);
      const input = JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(bytes));
      if (operation === 'check') {
        // A verifier consumes the entire session. It cannot receive a grant,
        // model claim, conversation, repository token, command or executable.
        requireFields(input, ['dispatchId', 'runtimeVersion', 'profile', 'deadline', 'sources']);
        if (dispatchId) return reply(409);
        if (
          input.runtimeVersion !== runtimeVersion ||
          !supportedCheckProfile(input.profile) ||
          typeof input.dispatchId !== 'string' ||
          !/^[a-f0-9]{64}$/.test(input.dispatchId) ||
          !Number.isSafeInteger(input.deadline) ||
          input.deadline <= Date.now() ||
          input.deadline > Date.now() + 60000
        )
          return reply(403);
        const { lockSha256 } = checkSources(input.sources, input.profile);
        dispatchId = input.dispatchId;
        const result = await runIntentChecks(input.sources, { profile: input.profile });
        if (Date.now() >= input.deadline) return reply(409);
        return reply(200, {
          dispatchId,
          runtimeVersion,
          result,
          ...(lockSha256 && { lockSha256 }),
        });
      }
      if (operation === 'result') {
        requireFields(input, ['dispatchId']);
        if (!output || !dispatchId || dispatchId !== input.dispatchId) return reply(409);
        return reply(200, output);
      }
      requireFields(input, [
        'payload',
        'dispatchId',
        'grant',
        'checkpoint',
        'sourceId',
        'deadline',
        'runtimeVersion',
        ...Object.keys(endpoints),
        ...(redeem ? ['claim'] : []),
      ]);
      const { payload, deadline } = input;
      const scope = await verifyGatewayGrant(input.grant, {
        publicKeyFor: async () => verificationKey,
      });
      if (
        scope.mode !== 'stage' ||
        Boolean(scope.unitSlug) !== (scope.sectionIndex !== null) ||
        scope.unitSlug !== (payload.unitSlug ?? null) ||
        scope.sectionIndex !== (payload.sectionIndex ?? null) ||
        [
          'projectId',
          'intentId',
          'executionId',
          'stageId',
          'stageCallbackId',
          'orchestratorRunId',
        ].some((k) => !scope[k] || scope[k] !== payload[k]) ||
        !/^[a-f0-9]{64}$/.test(input.dispatchId) ||
        !Number.isSafeInteger(deadline) ||
        deadline <= Date.now() ||
        deadline > scope.expiresAt * 1000 ||
        input.runtimeVersion !== runtimeVersion ||
        Object.entries(endpoints).some(([k, v]) => input[k] !== v) ||
        payload.requestedCli !== (redeem ? 'copilot' : 'codex') ||
        (redeem && (typeof input.claim !== 'string' || !/^[a-f0-9]{64}$/.test(input.claim)))
      )
        return reply(403);
      // No await between the one-shot check and consumption. Losing the
      // HTTP response never cancels or restarts the accepted stage.
      if (dispatchId) return reply(409);
      dispatchId = input.dispatchId;
      output = { state: 'RUNNING', dispatchId };
      const signal = AbortSignal.timeout(Math.max(1, deadline - Date.now()));
      void run(input, { root, invoke, runtimeFor, execute, signal }).then(
        (result) => {
          output = signal.aborted ? { state: 'FAILED', dispatchId } : result;
        },
        () => {
          output = { state: 'FAILED', dispatchId };
        },
      );
      return reply(200, output);
    } catch {
      return reply(400);
    }
  });
}
