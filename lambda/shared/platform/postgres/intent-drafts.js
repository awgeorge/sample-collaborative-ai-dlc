import { isDeepStrictEqual } from 'node:util';
import { RELEASE_LIBRARY_TYPES } from '../../blocks.js';
import { pruneSkipsForGrid } from '../../composed-grid.js';
import { normalizeConversationLanguage } from '../../conversation-language.js';
import { validateBusinessDraft } from '../../business-draft.js';
import { normalizeAidlcSettings } from '../../intent-aidlc-settings.js';
import { planProjectionOptions } from '../../intent-projection.js';
import { effectiveStageSkipping, normalizeSkipStageIds } from '../../stage-skip.js';
import { DEFAULT_TENANT } from '../../tenant.js';
import { buildExecutionPlan, workflowScopes } from '../../v2-execution-plan.js';
import { buildExecutionMeta } from '../../v2-process-keys.js';
import { loadPinnedLibrary } from '../authorization.js';
import {
  PlatformError,
  conditionalFailure,
  requireFields,
  requireIdentifier,
} from '../contracts.js';
import { projectRepositories } from '../project-input.js';
import { requireSpaceAccess } from './access.js';
import { transaction } from './database.js';
import { ensureIntentAnchor } from './knowledge-scope.js';

const selection = ['scope', 'skipStageIds', 'composedGrid', 'policyScope', 'aidlcSettings'];
const configuration = ['methodologyReleaseId', 'constructionGateAutonomy'];
const unavailable = () =>
  new PlatformError('WORKFLOW_UNAVAILABLE', 'The project workflow version is unavailable', 409);

// Only revision races can be retried from the current shared document.
export function assertDraftRevision(draft, expected) {
  if ((draft.draftRevision ?? 0) !== expected)
    throw new PlatformError('edit_conflict', 'Draft changed. Reload and retry.', 409);
}

async function snapshot(library, project, input) {
  if (input.constructionGateAutonomy !== undefined && input.constructionGateAutonomy !== 'gated')
    throw new PlatformError(
      'construction_autonomy_unavailable',
      'Hosted intents require gated execution',
    );
  const { methodologyRelease, assertCurrent } = await library.releases.selectForIntent(
    input.methodologyReleaseId,
  );
  const { catalog } = await library.resolver.loadReleaseClosure({ methodologyRelease });
  const { workflowId } = project;
  const base = catalog.workflow;
  // Stock workflows and their SYSTEM blocks come entirely from the
  // verified closure. A user fork needs an immutable composition and
  // explicit overlay versions before the runtime resolver may read it.
  let workflowVersion = project.workflowVersion ?? base.workflowVersion;
  const methodologyPins = {};
  if (workflowId !== base.id || workflowVersion !== base.workflowVersion) {
    const key = { tenantId: DEFAULT_TENANT, workflowId };
    const fork =
      project.workflowVersion == null
        ? await library.repository.latestWorkflowVersion(key)
        : await library.repository.getWorkflowVersion({ ...key, workflowVersion });
    if (!fork) throw unavailable();
    workflowVersion = fork.workflowVersion;
    const overlay = await library.loadAuthoringReleaseLibrary({
      methodologyRelease,
      placements: fork.placements,
    });
    for (const [type, field] of Object.entries(RELEASE_LIBRARY_TYPES)) {
      const entries = Object.values(overlay[field]).filter(
        (block) => block.tenantId === DEFAULT_TENANT,
      );
      if (entries.length)
        methodologyPins[type] = Object.fromEntries(
          entries.map(({ id, tenantId, version }) => [id, { tenantId, version }]),
        );
    }
  }
  const repos = projectRepositories(project).toSorted(
    (a, b) => Number(b.role === 'primary') - Number(a.role === 'primary'),
  );
  return {
    assertCurrent,
    fields: {
      workflowId,
      workflowVersion,
      methodologyRelease,
      methodologyPins,
      aidlcRepoRef: methodologyRelease.sourceSha,
      cliModels: project.cliModels,
      tierModels: project.tierModels,
      conversationLanguage: project.conversationLanguage,
      repos: repos.map((repo) => repo.url),
      repoProviders: Object.fromEntries(repos.map((repo) => [repo.url, repo.provider])),
      gitProvider: project.gitProvider,
      constructionGateAutonomy: 'gated',
      stageSkipping: effectiveStageSkipping('disabled', project.stageSkipping),
      maxParallelUnits: project.maxParallelUnits,
      parkReleaseSeconds: project.parkReleaseSeconds,
      prStrategy: project.prStrategy,
    },
  };
}

async function validateSelection(library, meta) {
  const resolved = await loadPinnedLibrary(library, meta);
  const scopes = workflowScopes(resolved.workflow);
  const scope =
    meta.scope ??
    (meta.composedGrid ? 'composed' : scopes.has('feature') ? 'feature' : [...scopes][0]);
  requireIdentifier(scope, 'scope');
  if (
    (!meta.composedGrid && !scopes.has(scope)) ||
    (meta.policyScope != null && (!meta.composedGrid || !scopes.has(meta.policyScope)))
  )
    throw new PlatformError('INVALID_SCOPE', 'Choose a scope from the pinned workflow');
  const skips = meta.skipStageIds;
  if (
    skips != null &&
    (!Array.isArray(skips) ||
      skips.some((id) => typeof id !== 'string' || !id.trim()) ||
      (skips.length && meta.stageSkipping !== 'enabled'))
  )
    throw new PlatformError('INVALID_STAGE_SELECTION', 'Invalid or disabled stage skipping');
  const skipStageIds = pruneSkipsForGrid(normalizeSkipStageIds(skips), meta.composedGrid);
  const { valid, plan } = buildExecutionPlan({
    ...resolved,
    ...planProjectionOptions({ ...meta, scope, skipStageIds }, { intentSettings: null }),
  });
  if (
    !valid ||
    !plan.stages.length ||
    plan.workflowId !== meta.workflowId ||
    plan.workflowVersion !== meta.workflowVersion
  )
    throw new PlatformError(
      'INVALID_INTENT_PLAN',
      'Choose a valid nonempty plan from the pinned workflow',
    );
  const settings = normalizeAidlcSettings({
    settings: meta.aidlcSettings,
    authored: plan.aidlcSettingsAuthored ?? {},
  });
  if (settings.error) throw new PlatformError(settings.error.code, settings.error.message);
  const item = { ...meta, scope, skipStageIds, aidlcSettings: settings.value };
  if (
    settings.value &&
    !buildExecutionPlan({ ...resolved, ...planProjectionOptions(item, {}) }).valid
  )
    throw new PlatformError('INVALID_INTENT_PLAN', 'Invalid settings for the pinned workflow');
  return { item, dropped: settings.dropped.map(({ key }) => key) };
}

export function createIntentDrafts({
  issueSource,
  intentLaunch,
  pool,
  binding,
  library,
  ids,
  clock,
  lock,
  insertExecution,
  saveMeta,
}) {
  async function read(db, { projectId, userId, intentId, input }) {
    await requireSpaceAccess(db, projectId, userId, 'write');
    const project = (
      await db.query('SELECT data FROM knowledge_projects WHERE project_id=$1 FOR SHARE', [
        projectId,
      ])
    ).rows[0]?.data;
    if (project?.kind !== 'v2')
      throw new PlatformError('INVALID_PROJECT_KIND', 'Project is not a v2 project');
    if (!intentId) return { project };
    const draft = await lock(db, intentId);
    if (draft.projectId !== projectId || draft.intentId !== intentId)
      throw new PlatformError('INTENT_NOT_FOUND', 'Intent not found in this space', 404);
    if (draft.status !== 'DRAFT') throw conditionalFailure('This intent is no longer a draft');
    if (Boolean(draft.configurationPending) !== Boolean(input.configuration))
      throw conditionalFailure('Expected the current draft configuration');
    assertDraftRevision(draft, input.ifDraftRevision);
    return { project, draft };
  }

  async function save(request) {
    const { projectId, userId, intentId, input } = request;
    const config = input?.configuration;
    if (intentId) {
      requireFields(
        input,
        config !== undefined
          ? ['configuration', 'ifDraftRevision']
          : ['title', 'prompt', 'source', 'conversationLanguage', 'ifDraftRevision', ...selection],
      );
      if (!Number.isSafeInteger(input.ifDraftRevision) || input.ifDraftRevision < 0)
        throw new PlatformError(
          'edit_precondition_required',
          'Read the draft before editing it',
          428,
        );
      if (
        input.aidlcSettings !== undefined &&
        input.scope === undefined &&
        input.composedGrid === undefined
      )
        throw new PlatformError(
          'selection_required_with_settings',
          'Save settings with the scope or stage grid',
        );
      if (config !== undefined) {
        requireFields(config, ['kind', 'initial', ...configuration]);
        if (config.kind !== 'aidlc' || config.initial !== true)
          throw new PlatformError(
            'INVALID_CONFIGURATION',
            'Expected initial methodology configuration',
          );
      }
    } else {
      requireFields(input, [
        'draftOnly',
        'title',
        'prompt',
        'source',
        ...configuration,
        ...selection,
      ]);
      if (input.draftOnly !== undefined && input.draftOnly !== false)
        throw new PlatformError('INVALID_DRAFT', 'Expected a configured draft');
    }
    const before = await transaction(pool, (db) => read(db, request));
    const { project, draft } = before;
    const text = { title: draft?.title, prompt: draft?.prompt };
    for (const field of ['title', 'prompt'])
      if (Object.hasOwn(input, field)) text[field] = input[field];
    const invalid = validateBusinessDraft(text);
    if (invalid) throw new PlatformError('INVALID_DRAFT', invalid.error);
    const issue = await issueSource.prepare(request);
    const id = intentId ?? ids();
    const pin = !draft || config ? await snapshot(library, project, config ?? input) : null;
    const meta = pin
      ? buildExecutionMeta({
          ...pin.fields,
          platform: binding,
          executionId: id,
          projectId,
          intentId: id,
          status: 'DRAFT',
          source: draft?.source,
          attachments: draft?.attachments,
          attachmentRevision: draft?.attachmentRevision,
          startedBy: draft?.startedBy ?? userId,
          startedAt: draft?.startedAt ?? clock(),
        })
      : { ...draft };
    if (issue !== undefined) meta.source = issue?.source ?? null;
    if (pin) {
      meta.cliModels = { ...meta.cliModels, copilot: intentLaunch.model };
      meta.intentRoute = intentLaunch.route;
      meta.intentOAuthClientId = intentLaunch.oauthClientId;
      meta.branch = 'intent-' + id;
    } else if (
      !meta.methodologyRelease ||
      meta.intentRoute !== intentLaunch.route ||
      meta.intentOAuthClientId !== intentLaunch.oauthClientId
    ) {
      throw conditionalFailure('Draft belongs to another intent host');
    }
    if (Object.hasOwn(input, 'conversationLanguage')) {
      const language = normalizeConversationLanguage(input.conversationLanguage);
      if (!language.valid)
        throw new PlatformError('INVALID_CONVERSATION_LANGUAGE', 'Invalid language');
      meta.conversationLanguage = language.value;
    }
    if (Object.hasOwn(input, 'composedGrid') && !Object.hasOwn(input, 'policyScope'))
      meta.policyScope = null;
    for (const key of selection) if (Object.hasOwn(input, key)) meta[key] = input[key];
    const { item, dropped } = await validateSelection(library, {
      ...meta,
      ...text,
      draftRevision: draft ? input.ifDraftRevision + 1 : 0,
    });
    const saved = await transaction(pool, async (db) => {
      if (!isDeepStrictEqual(before, await read(db, request)))
        throw conditionalFailure('Project or draft changed');
      await pin?.assertCurrent(db);
      const result = await (draft ? saveMeta(db, item) : insertExecution(db, item));
      await issueSource.save(db, result, issue);
      await ensureIntentAnchor(
        db,
        { projectId, intentId: id, title: item.title ?? '', revision: item.draftRevision },
        clock,
      );
      return result;
    });
    return dropped.length ? { ...saved, aidlcSettingsDropped: dropped } : saved;
  }
  function supports(meta) {
    if (meta.configurationPending) return meta.status === 'DRAFT';
    return (
      ['DRAFT', 'CREATED', 'RUNNING', 'WAITING', 'FAILED', 'CANCELLED', 'SUCCEEDED'].includes(
        meta.status,
      ) &&
      !!meta.methodologyRelease &&
      !meta.methodologyReleaseTest &&
      meta.intentRoute === intentLaunch.route &&
      meta.intentOAuthClientId === intentLaunch.oauthClientId
    );
  }
  return Object.freeze({ save, supports, route: intentLaunch.route, model: intentLaunch.model });
}
