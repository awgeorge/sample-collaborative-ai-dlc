// Pull a JSON object out of a model answer that may be wrapped in prose or a
// ```json fence. Returns the parsed object or null — enrichment is strictly
// fail-open, so an unparseable answer is a skip, never an error.
export const extractJsonObject = (text = '') => {
  const body = String(text ?? '');
  const fenced = body.match(/```(?:json)?\s*\n([\s\S]*?)\n```/i);
  const candidates = [];
  if (fenced) candidates.push(fenced[1]);
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start >= 0 && end > start) candidates.push(body.slice(start, end + 1));
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {
      /* try the next candidate */
    }
  }
  return null;
};
