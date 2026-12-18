import { gateDocumentKind } from '../gate-draft.js';
import { supportsGateAttachments } from '../intent-attachment-keys.js';
import {
  storedIntentDetail,
  mapHumanTask,
  mapCompose,
  gateAnswerEvent,
} from '../intent-detail-dto.js';
import { buildIntentAudit } from '../intent-audit.js';
import { readIntentOutputs } from '../intent-output-view.js';
import { makePriceResolver } from '../model-pricing.js';
import {
  deliveryView,
  deliveryPullRequestRows,
  recordedPullRequests,
} from '../final-delivery-view.js';
import { assessExecutionCompletion, unitCompletion } from '../unit-completion.js';
import { buildExecutionPlan } from '../v2-execution-plan.js';
import { planProjectionOptions } from '../intent-projection.js';
import { envelopeBytes } from '../artifact-content-page.js';
import { isExecutionReadOnly, PlatformError } from './contracts.js';
import { intentRunVersion } from './intent-workflow.js';

const unpriced = makePriceResolver(null);
const detailLimit = 4 * 1024 * 1024;
export function storedIntentCapabilities(meta, platform) {
  const readOnly = isExecutionReadOnly(meta, platform.binding);
  const drafts = platform.controllerActivities?.intentWorkflow?.drafts;
  const hosted = !readOnly && drafts?.supports(meta);
  return {
    executionEnabled: Boolean(hosted),
    readOnly,
    gateAttachmentsSupported: Boolean(hosted && supportsGateAttachments(meta)),
    ...(hosted && {
      hostedCopilot: {
        model: meta.cliModels?.copilot ?? drafts.model,
        ...(meta.orchestratorRunId && { runVersion: intentRunVersion(meta) }),
        ...(meta.status === 'RUNNING' && meta.hostedLanesParked && { lanesParked: true }),
        ...(meta.hostedGitRecovery && { gitRecovery: meta.hostedGitRecovery }),
      },
    }),
  };
}

// A present draftFeedback field advertises backup support, including
// before the first edit. Old hosts and other kinds of gate omit it.
export function mapStoredGate(task, executionEnabled) {
  return {
    ...mapHumanTask(task),
    resumeAvailable: false,
    ...(executionEnabled &&
      task.status === 'pending' &&
      gateDocumentKind(task) === 'review' && {
        draftFeedback: task.draftFeedback ?? null,
      }),
  };
}

export function createIntentReadHttp({ platform, clock }) {
  const loadPlan = async (meta) => {
    if (!platform.library)
      throw new PlatformError('CATALOG_UNAVAILABLE', 'Pinned workflow storage is unavailable', 503);
    const resolved = await platform.library.loadLibrary({
      workflowId: meta.workflowId,
      workflowVersion: meta.workflowVersion,
      methodologyPins: meta.methodologyPins,
      methodologyRelease: meta.methodologyRelease,
      aidlcRepoRef: meta.aidlcRepoRef,
    });
    return buildExecutionPlan({ ...resolved, ...planProjectionOptions(meta, {}) });
  };
  return async (scope, part, params) => {
    const limited = (body) => {
      if (envelopeBytes(body) > detailLimit)
        throw new PlatformError(
          'INTENT_DETAIL_LIMIT',
          part
            ? 'Stored intent response exceeds 4 MiB'
            : 'Intent detail exceeds 4 MiB; request artifactContent=separate for paged document bodies',
          413,
        );
      return { status: 200, body };
    };
    if (part === 'outputs') {
      try {
        return {
          status: 200,
          body: await readIntentOutputs({
            store: platform.execution,
            executionId: scope.intentId,
            query: Object.fromEntries(params),
            nowMs: Date.parse(clock()),
          }),
        };
      } catch (error) {
        if (error.code === 'INVALID_OUTPUT_CURSOR')
          throw new PlatformError(error.code, error.message, 400);
        throw error;
      }
    }
    const records = await platform.execution.getExecutionRecords(scope.intentId, {
      includeOutputs: false,
    });
    const { meta } = records;
    if (!meta || meta.projectId !== scope.projectId)
      throw new PlatformError('INTENT_NOT_FOUND', 'Intent not found in this space', 404);
    if (part === 'composes') return limited({ composes: records.composes.map(mapCompose) });
    const completion = ['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(meta.status)
      ? await assessExecutionCompletion({ records, loadPlan })
      : unitCompletion(records);
    if (part === 'audit')
      return limited({
        ...buildIntentAudit({ records }),
        completion: ['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(meta.status) ? completion : null,
      });
    const separateContent = params.get('artifactContent') === 'separate';
    const heads = await platform.knowledge.readArtifactHeads(scope, {
      withContent: !separateContent,
    });
    const artifacts = separateContent ? heads.map(({ content: _content, ...head }) => head) : heads;
    const capabilities = storedIntentCapabilities(meta, platform);
    const gates = records.humanTasks.map((task) =>
      mapStoredGate(task, capabilities.executionEnabled),
    );
    const delivery = deliveryView(meta, recordedPullRequests(records));
    const pullRequests = deliveryPullRequestRows(delivery);
    const body = storedIntentDetail({
      records,
      artifacts,
      pullRequests,
      completion,
      gates,
      answerEvents: gates
        .filter((gate) => gate.kind === 'question' && gate.answeredAt)
        .map((gate) => gateAnswerEvent(gate)),
      priceFor: unpriced,
      delivery,
      executionEnabled: false,
    });
    Object.assign(body.intent, capabilities);
    return limited(body);
  };
}
