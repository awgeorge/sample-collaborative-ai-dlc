import { createHash } from 'node:crypto';
import { buildExecutionPlan } from '../v2-execution-plan.js';
import { planProjectionOptions } from '../intent-projection.js';
import { loadPinnedLibrary } from './authorization.js';
import { requireFields, requireIdentifier, PlatformError } from './contracts.js';

const fields = ['projectId', 'intentId', 'orchestratorRunId', 'route'];

export function intentScope(input) {
  requireFields(input, fields);
  return Object.fromEntries(fields.map((key) => [key, requireIdentifier(input[key], key)]));
}

export function intentKey(scope, ...parts) {
  return createHash('sha256')
    .update(JSON.stringify([...fields.map((key) => scope[key]), ...parts]))
    .digest('hex');
}

export const intentSignalId = (scope, name, callback = null) => intentKey(scope, name, callback);

// A browser can compare runs without receiving a controller or callback ID.
export const intentRunVersion = (meta) =>
  intentKey({ ...meta, route: meta.intentRoute }, 'dashboard-version');

const unsupported = () =>
  new PlatformError('UNSUPPORTED_INTENT_PLAN', 'Expected a pinned sequential workflow', 409);

// Resolve the execution's selection once, before publishing the start. Never
// turn a parallel section into a single invocation of its template stage.
export async function loadIntentPlan(library, meta) {
  if (
    meta.engine === 'native' ||
    meta.rewindFromStageId ||
    !Number.isSafeInteger(meta.workflowVersion) ||
    meta.workflowVersion < 1 ||
    !meta.workflowId ||
    (!meta.methodologyRelease &&
      ['AGENT', 'SENSOR', 'RULE', 'ARTIFACT', 'KNOWLEDGE'].some(
        (type) => !meta.methodologyPins?.[type],
      ))
  )
    throw unsupported();
  const resolved = await loadPinnedLibrary(library, meta);
  const { valid, plan } = buildExecutionPlan({ ...resolved, ...planProjectionOptions(meta, {}) });
  if (
    !valid ||
    plan.workflowId !== meta.workflowId ||
    plan.workflowVersion !== meta.workflowVersion ||
    !plan.stages.length ||
    plan.summary.perUnitStages ||
    plan.stages.some(
      (stage) =>
        stage.notImplemented ||
        !['required', 'none'].includes(stage.humanValidation) ||
        (!meta.methodologyRelease &&
          stage.stageVersion !==
            (stage.pinnedVersion ?? meta.methodologyPins.STAGE?.[stage.stageId]?.version)),
    )
  )
    throw unsupported();
  return plan;
}
