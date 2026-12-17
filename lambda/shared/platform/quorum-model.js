// Keep the durable dispatch and disposable worker on the same wire limits.
export const isPinnedCopilotModel = (model) =>
  typeof model === 'string' &&
  /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(model) &&
  model.toLowerCase() !== 'auto';

export const isPinnedQuorumModel = isPinnedCopilotModel;

export const isQuorumPrompt = (prompt) =>
  typeof prompt === 'string' && prompt.length > 0 && Buffer.byteLength(prompt) <= 2 * 1024 * 1024;

export function boundedQuorumResult(result) {
  if (
    result?.ok !== true ||
    typeof result.text !== 'string' ||
    !result.text.trim() ||
    result.text.includes('\0') ||
    Buffer.byteLength(result.text) > 256 * 1024
  )
    return { ok: false };
  return { ok: true, text: result.text };
}
