import { withoutGateDraft } from '../gate-draft.js';
import { issueInputChunk } from './intent-issue-input.js';
import { createStoreGateway } from '../engine-data/store-gateway.js';
import { createNamespaceDispatch } from '../engine-data/gateway-common.js';
import { verifyGatewayGrant } from '../gateway-grant.js';
import { createPostgresGraphGateway } from './postgres/engine-graph.js';
import { createPostgresCatalogGateway } from './postgres/engine-catalog.js';
import { readHttpJson } from './http.js';
import { PlatformError, requireFields } from './contracts.js';

const response = (status, body) => ({
  status,
  headers: {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  },
  body: JSON.stringify(body),
});

/**
 * Worker endpoint, authenticated by the existing scoped capability grant.
 * It neither accepts an Entra user token as a grant nor issues new grants.
 */
export function createEngineDataHttp({
  execution,
  knowledge,
  library,
  discussions,
  publicKeyFor,
  isRetired,
  authorizeGrant,
  authorizeAttachment,
  blobs,
  audit = () => {},
}) {
  if (typeof publicKeyFor !== 'function' || typeof isRetired !== 'function' || !execution)
    throw new PlatformError(
      'ENGINE_DATA_CONFIGURATION_REQUIRED',
      'Trusted verification keys and live retirement checks are required',
      503,
    );
  const workerStore = {
    ...execution,
    getHumanTask: async (...args) => withoutGateDraft(await execution.getHumanTask(...args)),
    async getExecutionRecords(...args) {
      const records = await execution.getExecutionRecords(...args);
      return records?.humanTasks
        ? { ...records, humanTasks: records.humanTasks.map(withoutGateDraft) }
        : records;
    },
  };
  const verify = (token) => verifyGatewayGrant(token, { publicKeyFor, isRetired });
  const createGateway = (verifyGrant) =>
    createNamespaceDispatch(
      {
        'store.': createStoreGateway({
          verifyGrant,
          createStore: () => workerStore,
          atomicStageWrites: true,
          audit,
          env: { RUNTIME_MCP_CREDENTIALS: 'gateway_only' },
        }),
        ...(knowledge
          ? {
              'graph.': createPostgresGraphGateway({
                execution,
                knowledge,
                discussions,
                verifyGrant,
                audit,
              }),
            }
          : {}),
        ...(library
          ? { 'catalog.': createPostgresCatalogGateway({ verifyGrant, library, audit }) }
          : {}),
      },
      { audit },
    );
  const gateway = authorizeGrant
    ? (event) =>
        createGateway(async (token) => {
          const scope = await verify(token);
          await authorizeGrant(scope, event.op);
          return scope;
        })(event)
    : createGateway(verify);
  return async (request) => {
    if (request.method !== 'POST') return response(405, { error: { code: 'METHOD_NOT_ALLOWED' } });
    try {
      const event = await readHttpJson(request, 5 * 1024 * 1024);
      requireFields(event, ['op', 'args', 'grant']);
      if (event.op === 'blob.readAttachmentChunk' && authorizeAttachment && blobs) {
        try {
          const grant = await verify(event.grant);
          const result = await issueInputChunk({
            grant,
            blobs,
            args: event.args,
            authorize: (id) => authorizeAttachment(grant, id),
          });
          return response(200, { ok: true, result });
        } catch {
          return response(403, {
            error: { code: 'ATTACHMENT_UNAVAILABLE', message: 'Attachment unavailable' },
          });
        }
      }
      return response(200, await gateway(event));
    } catch (error) {
      return error instanceof PlatformError
        ? response(error.statusCode, {
            error: { name: error.name, code: error.code, message: error.message },
          })
        : response(503, {
            error: {
              name: 'EngineDataError',
              code: 'ENGINE_DATA_UNAVAILABLE',
              message: 'Engine data request failed',
            },
          });
    }
  };
}

export const createEngineStoreHttp = createEngineDataHttp;
