import { mapIntent } from './intent-dto.js';

const sourceFields = ['sourceBindingId', 'sourceResourceType', 'sourceResourceId'];
const summaryFields = [
  'id',
  'title',
  'status',
  'createdAt',
  'updatedAt',
  'completedAt',
  'currentStage',
  'pendingHumanTaskId',
  'resumeRequired',
];

// Call only after the caller has checked read access to the requested space.
// Apply the 200-intent window across all statuses before matching the source.
export async function lookupIntentSource({ store, projectId, query }) {
  if (!sourceFields.some((field) => query[field] !== undefined)) return null;
  if (sourceFields.some((field) => typeof query[field] !== 'string' || !query[field].trim()))
    return {
      status: 400,
      body: { error: 'Source binding, resource type and resource ID are required' },
    };
  const { items, complete } = await store.listRecentProjectExecutionSummaries({
    projectId,
    limit: 200,
  });
  const matches = items.filter(
    (meta) =>
      meta.status !== 'CANCELLED' &&
      meta.status !== 'FAILED' &&
      meta.source?.bindingId === query.sourceBindingId &&
      meta.source.resourceType === query.sourceResourceType &&
      meta.source.resourceId === query.sourceResourceId,
  );

  return {
    status: 200,
    body: {
      items: matches.map((meta) => {
        // Reuse the DTO mapper, including its removal of resume callback IDs.
        const intent = mapIntent(meta);
        return Object.fromEntries(summaryFields.map((field) => [field, intent[field]]));
      }),
      complete,
    },
  };
}
