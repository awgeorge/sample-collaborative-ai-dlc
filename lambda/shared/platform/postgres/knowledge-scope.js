import {
  PlatformError,
  requireIdentifier,
  conditionalFailure,
  assertExecutionPlatform,
} from '../contracts.js';

export async function lockKnowledgeScope(db, scope, ownership, binding) {
  const keys = [
    requireIdentifier(scope.projectId, 'projectId'),
    requireIdentifier(scope.intentId, 'intentId'),
  ];
  const meta = (
    await db.query('SELECT data FROM executions WHERE execution_id=$1 FOR UPDATE', [scope.intentId])
  ).rows[0]?.data;
  if (meta) {
    if (meta.projectId !== scope.projectId)
      throw conditionalFailure('Execution belongs to another space');
    if (!binding)
      throw new PlatformError(
        'PLATFORM_CONFIGURATION_REQUIRED',
        'Artifact mutations require an execution platform binding',
        503,
      );
    assertExecutionPlatform(meta, binding);
  }
  if (ownership) {
    for (const name of ['orchestratorRunId', 'stageInstanceId', 'stageCallbackId'])
      requireIdentifier(ownership[name], name);
    const stage = (
      await db.query('SELECT data FROM process_records WHERE execution_id=$1 AND record_key=$2', [
        scope.intentId,
        `STAGE#${ownership.stageInstanceId}`,
      ])
    ).rows[0]?.data;
    if (
      !meta ||
      !['RUNNING', 'WAITING'].includes(meta.status) ||
      meta.orchestratorRunId !== ownership.orchestratorRunId ||
      stage?.callbackClosed ||
      stage?.stageCallbackId !== ownership.stageCallbackId
    )
      throw conditionalFailure('Artifact worker ownership changed');
  }
  if (
    !(
      await db.query(
        'SELECT 1 FROM knowledge_intents WHERE project_id=$1 AND intent_id=$2 FOR UPDATE',
        keys,
      )
    ).rowCount
  )
    throw new PlatformError('INTENT_NOT_FOUND', 'Intent not found in this space', 404);
  return meta;
}

export async function ensureIntentAnchor(
  db,
  { projectId, intentId, title = '', revision = 0 },
  clock,
) {
  if (!Number.isSafeInteger(revision) || revision < 0)
    throw new PlatformError('INVALID_REVISION', 'Intent projection revision must be non-negative');
  const data = {
    id: intentId,
    projectId,
    title,
    projectionRevision: revision,
    createdAt: clock(),
  };
  await db.query(
    `INSERT INTO knowledge_intents(project_id,intent_id,data) VALUES($1,$2,$3)
         ON CONFLICT(intent_id) DO UPDATE SET data=knowledge_intents.data ||
           jsonb_build_object('title',EXCLUDED.data->'title','projectionRevision',EXCLUDED.data->'projectionRevision')
         WHERE knowledge_intents.project_id=EXCLUDED.project_id
           AND COALESCE((knowledge_intents.data->>'projectionRevision')::integer,-1)<
             (EXCLUDED.data->>'projectionRevision')::integer`,
    [requireIdentifier(projectId, 'projectId'), requireIdentifier(intentId, 'intentId'), data],
  );

  const current = (
    await db.query('SELECT data FROM knowledge_intents WHERE project_id=$1 AND intent_id=$2', [
      projectId,
      intentId,
    ])
  ).rows[0]?.data;
  if (!current) throw conditionalFailure('The intent identity belongs to another space');
  return current;
}
