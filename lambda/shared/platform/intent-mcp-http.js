import { z } from 'zod';
import { verifyGatewayGrant } from '../gateway-grant.js';
import { buildToolHandlers, toolSchemas } from '../mcp/server.js';
import { createProcessBridge } from '../mcp/process-bridge.js';
import {
  AIDLC_TARGET,
  toolAllowedForContext,
  splitQualifiedToolName,
} from '../mcp/gateway-authorization.js';
import {
  GRANT_HEADER,
  SESSION_HEADER,
  decodeGatewaySession,
  scopeFromGrantAndSession,
} from '../mcp/gateway-session.js';
import { requireFields } from './contracts.js';
import { readHttpJson } from './http.js';
import { checkContent } from './intent-checkpoint.js';
import {
  readIssueInput,
  issueToolContent,
  documentHeader,
  documentKind,
} from './intent-issue-input.js';
import {
  governedTools,
  governedStageTools,
  requiresPlan,
  checksTool,
  issueTool,
  issueToolSchema,
  workspaceTools,
  planTool,
} from './intent-session.js';
import { createIntentCopilotAuthorization } from './postgres/intent-copilot.js';

const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
const deny = () => ({ status: 403, headers, body: '{}' });

// The worker owns stdio and tool discovery. Only individual, authenticated
// calls reach this private handler. It has no vault or controller operations.
export function createIntentMcpHttp({
  pool,
  binding,
  oauthClientId,
  publicKeyFor,
  execution,
  knowledge,
  blobs,
  now = Date.now,
}) {
  const { authorizeTool, authorizeAttachment, authorizeWorkspace } =
    createIntentCopilotAuthorization({
      pool,
      binding,
      oauthClientId,
      now,
    });
  return async (request) => {
    if (
      request.method !== 'POST' ||
      ['authorization', 'cookie', 'origin'].some((key) => request.headers.has(key))
    )
      return deny();
    try {
      const input = await readHttpJson(request, 5 * 1024 * 1024);
      requireFields(input, ['name', 'arguments']);
      const { target, tool } = splitQualifiedToolName(input.name);
      const workspace = workspaceTools.includes(tool);
      if (!workspace && tool !== planTool && tool !== issueTool && !governedTools.includes(tool))
        return deny();
      const token = request.headers.get(GRANT_HEADER);
      const grant = await verifyGatewayGrant(token, { publicKeyFor, now });
      if (
        grant.mode !== 'stage' ||
        Boolean(grant.unitSlug) !== (grant.sectionIndex !== null) ||
        !grant.orchestratorRunId ||
        !grant.stageCallbackId
      )
        return deny();
      const context = scopeFromGrantAndSession(
        grant,
        decodeGatewaySession(request.headers.get(SESSION_HEADER)),
        { remoteStore: true },
      );
      const { scope } = context;
      if (tool === issueTool) {
        if (target !== AIDLC_TARGET || context.role !== 'author') return deny();
        const { attachmentId, offset } = z
          .object(issueToolSchema(z))
          .strict()
          .parse(input.arguments);
        const file = await readIssueInput({
          blobs,
          grant,
          attachmentId,
          authorize: (id) => authorizeAttachment(grant, id, scope),
        });
        const { mimeType, size, sha256 } = file.pin;
        // No object handles, paths or raw documents cross the tool boundary.
        const result =
          request.headers.get(documentHeader) === '1' && documentKind(mimeType)
            ? { document: { attachmentId, mimeType, size, sha256 } }
            : { content: issueToolContent(file, offset) };
        return { status: 200, headers, body: JSON.stringify(result) };
      }
      const { stageInstanceId, orchestratorRunId, stageCallbackId, stageId, stageAttempt } = scope;
      const ownership = { stageInstanceId, orchestratorRunId, stageCallbackId };
      // The process bridge scopes gate writes. Bind its append-only records
      // to the same current stage under the PostgreSQL execution lock.
      const store = {
        ...execution,
        appendOutput: (record) => execution.appendOutput({ ...record, ownership }),
        appendEvent: (record) => execution.appendEvent({ ...record, ownership }),
      };
      if (workspace || tool === planTool) {
        if (target !== AIDLC_TARGET || context.role !== 'author' || !scope.checkpointOwner)
          return deny();
        const mode = await authorizeWorkspace(grant, scope);
        if (!governedStageTools(false, mode).includes(tool)) return deny();
        if (workspace) {
          // The proxy sends only the operation. Paths and source bytes stay
          // in the isolated checkout, outside the gateway's request body.
          requireFields(input.arguments, []);
          if (
            requiresPlan(mode) &&
            ['write_workspace_file', 'delete_workspace_file', checksTool].includes(tool)
          ) {
            const bridge = createProcessBridge({ scope, store, parkGraceMs: 0 });
            if (!(await bridge.hasPlanApproval())) return deny();
          }
          return { status: 200, headers, body: JSON.stringify({ workspace: tool }) };
        }
        if (!scope.canAsk) return deny();
      }
      if (!toolAllowedForContext(context, target, tool)) return deny();
      const args = z
        .object(toolSchemas(z, scope.policy)[tool].shape)
        .strict()
        .parse(input.arguments);
      checkContent(Buffer.from(JSON.stringify(args)), [token]);
      if (
        tool === 'create_artifact' &&
        (args.links?.length || Object.keys(args.props ?? {}).length)
      )
        return deny();
      if (tool !== planTool) await authorizeTool(grant, scope);
      const bridge = createProcessBridge({ scope, store, parkGraceMs: 0 });
      await bridge.rehydrateAuthorizations();
      const writer = {
        async createArtifact({ id, artifactType, title, content }) {
          const saved = await knowledge.createArtifact(scope, {
            id,
            artifactType,
            title,
            content,
            ownership,
            provenance: { stageId, stageAttempt },
          });
          return { id: saved.id, artifactType: saved.artifactType, revision: saved.revision };
        },
      };
      const result = await buildToolHandlers({ writer, bridge })[tool](args);
      if (result.isError) return deny();
      return { status: 200, headers, body: JSON.stringify(result) };
    } catch {
      return deny();
    }
  };
}
