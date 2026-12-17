import { checkContent } from '../../shared/platform/intent-checkpoint.js';
// The gateway independently intersects this set with the stage's allowed
// operations. No direct repository, shell, URL or built-in GitHub tools.
export const governedTools = Object.freeze(['ask_question', 'create_artifact', 'send_output']);
export const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

const invalid = () => new Error('Copilot did not return a valid governed turn');
const tokensFrom = (data) => {
  const fields = {
    tokensInput: Number.isFinite(data.inputTokens)
      ? Math.max(
          0,
          data.inputTokens -
            (Number.isFinite(data.cacheReadTokens) ? data.cacheReadTokens : 0) -
            (Number.isFinite(data.cacheWriteTokens) ? data.cacheWriteTokens : 0),
        )
      : undefined,
    tokensOutput: data.outputTokens,
    tokensCacheRead: data.cacheReadTokens,
    tokensCacheWrite: data.cacheWriteTokens,
  };
  return Object.fromEntries(
    Object.entries(fields).filter(([, value]) => Number.isFinite(value) && value >= 0),
  );
};

export const createCopilotOutputSink = ({
  emit,
  onSession = () => {},
  onUsage = () => {},
  onError = () => {},
  governed,
  usageBaseline = null,
  saveUsageBaseline = () => {},
}) => {
  let pending = '';
  let remaining = 8 * 1024 * 1024;
  let failed = false,
    complete = false;
  const reject = () => {
    failed = true;
  };
  let sessionId = null;
  let checkpoint = null;
  const usageEvents = [];
  const calls = new Map();
  const observeSession = (id) => {
    if (governed && governed.expectedId && id !== governed.expectedId) return reject();
    if (typeof id !== 'string' || !UUID.test(id) || (sessionId && sessionId !== id)) {
      if (governed) return reject();
      onError('Copilot reported an invalid or changed session ID');
      return;
    }
    if (!sessionId) onSession(id);
    sessionId = id;
  };
  const consume = (line) => {
    if (!line.trim()) return;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      if (governed) return reject();
      onError('Copilot emitted a non-JSON output line');
      return;
    }
    const data = event.data ?? {};
    if (governed) {
      if (
        complete ||
        typeof event.type !== 'string' ||
        event.type === 'session.error' ||
        event.type === 'session.model_change' ||
        (data.model && data.model !== governed.model) ||
        (event.type === 'model.call_finished' && data.outcome !== 'success') ||
        (event.type === 'model.call_final_result' && data.result !== 'success') ||
        (event.type === 'session.mcp_servers_loaded' &&
          data.servers?.some((s) => s.status !== 'disabled' && s.name !== 'aidlc'))
      )
        return reject();
      if (event.type === 'result') {
        if (event.exitCode !== 0 || !event.sessionId) return reject();
        complete = true;
      }
      if (event.type === 'tool.execution_start') {
        const name = data.mcpToolName ?? data.toolName?.replace(/^aidlc-/, '');
        if (
          !data.toolCallId ||
          !governed.tools.includes(name) ||
          (data.mcpServerName && data.mcpServerName !== 'aidlc')
        )
          return reject();
      }
    }
    if (['session.start', 'session.resume'].includes(event.type) && data.sessionId) {
      observeSession(data.sessionId);
    } else if (event.type === 'result') {
      if (event.sessionId) observeSession(event.sessionId);
      if (event.exitCode !== 0) onError(`Copilot exited with ${event.exitCode}`);
    } else if (event.type === 'session.usage_checkpoint') {
      checkpoint = data.accountingSnapshot?.modelMetrics ?? null;
    } else if (event.type === 'assistant.message' && typeof data.content === 'string') {
      if (governed) checkContent(Buffer.from(data.content), governed.secrets);
      emit({ content: data.content, display: { type: 'message' } });
    } else if (event.type === 'tool.execution_start') {
      calls.set(data.toolCallId, data);
    } else if (event.type === 'tool.execution_complete') {
      const call = calls.get(data.toolCallId);
      if (!call) return;
      calls.delete(data.toolCallId);
      const name = call.mcpToolName || call.toolName || 'tool';
      const edit = ['create', 'edit', 'apply_patch', 'write_file'].includes(name);
      const content = `${name}: ${data.success === false ? 'failed' : 'completed'}`;
      emit({
        content,
        display: {
          type: edit ? 'edit' : 'tool',
          title: name,
          summary: content,
          ...(data.success === false ? { level: 'error' } : {}),
        },
      });
      if (data.success === false)
        onError(governed ? 'Copilot tool failed' : data.error?.message || `${name} failed`);
    } else if (event.type === 'assistant.usage') {
      usageEvents.push({ metrics: tokensFrom(data), event, model: data.model });
    } else if (event.type === 'session.error') {
      onError(data.message || data.errorType || 'Copilot session failed');
    }
  };
  return {
    write(chunk) {
      if (governed && (failed || (remaining -= Buffer.byteLength(chunk)) < 0)) return reject();
      pending += chunk;
      const lines = pending.split(/\r?\n/);
      pending = lines.pop() ?? '';
      for (const line of lines) {
        if (!governed) consume(line);
        else
          try {
            consume(line);
            if (failed) return;
          } catch {
            return reject();
          }
      }
    },
    flush() {
      if (pending) {
        try {
          consume(pending);
        } catch (error) {
          if (!governed) throw error;
          reject();
        }
      }
      if (governed && (failed || !complete || !sessionId || calls.size)) throw invalid();
      pending = '';
      if (!checkpoint) {
        for (const { metrics, event, model } of usageEvents) {
          if (Object.keys(metrics).length) onUsage(metrics, event, { model });
        }
        return;
      }
      if (!sessionId || (usageBaseline && usageBaseline.sessionId !== sessionId))
        throw new Error('Cannot account for Copilot usage without the same persisted session');
      if (
        governed &&
        (Object.keys(checkpoint).some((name) => name !== governed.model) ||
          Object.keys(usageBaseline?.models ?? {}).some((name) => !Object.hasOwn(checkpoint, name)))
      )
        throw invalid();
      const models = {};
      for (const [model, entry] of Object.entries(checkpoint)) {
        const total = tokensFrom(entry.usage ?? {});
        const previous = usageBaseline?.models?.[model] ?? {};
        if (governed && Object.keys(previous).some((name) => !Object.hasOwn(total, name)))
          throw invalid();
        const delta = Object.fromEntries(
          Object.entries(total).map(([key, value]) => [key, value - (previous[key] ?? 0)]),
        );
        if (Object.values(delta).some((value) => value < 0))
          throw new Error('Copilot session usage moved backwards; refusing guessed accounting');
        models[model] = total;
        if (Object.keys(delta).length) onUsage(delta, checkpoint, { model });
      }
      saveUsageBaseline({ sessionId, models });
    },
  };
};
