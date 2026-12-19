import { mkdir, realpath, readdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readCheckpointFile } from '../checkpoint-file.js';
import { checkContent } from '../../shared/platform/intent-checkpoint.js';
import { UUID } from './copilot-output.js';

const invalid = () => new Error('Invalid Copilot conversation');
const limit = 10 * 1024 * 1024;
const privateFile = { flag: 'wx', mode: 0o600 };
const decode = (bytes) => new TextDecoder('utf8', { fatal: true }).decode(bytes);
const metrics = ['tokensInput', 'tokensOutput', 'tokensCacheRead', 'tokensCacheWrite'];

function validate({ events, usage, model }, expected, id) {
  if (
    typeof id !== 'string' ||
    !UUID.test(id) ||
    model !== expected ||
    !Array.isArray(events) ||
    !events.length ||
    events[0]?.type !== 'session.start' ||
    events[0].data?.sessionId !== id ||
    !events.some((event) => event.type === 'user.message') ||
    events.some(
      (event, index) =>
        typeof event.type !== 'string' ||
        !event.data ||
        typeof event.data !== 'object' ||
        (index && event.type === 'session.start') ||
        (event.type === 'session.resume' && event.data.sessionId && event.data.sessionId !== id),
    )
  )
    throw invalid();
  if (usage == null) return;
  const totals = usage.models?.[model];
  if (
    usage.sessionId !== id ||
    !totals ||
    typeof totals !== 'object' ||
    Array.isArray(totals) ||
    Object.keys(usage.models).length !== 1 ||
    Object.entries(totals).some(
      ([key, value]) => !metrics.includes(key) || !Number.isSafeInteger(value) || value < 0,
    )
  )
    throw invalid();
}

// The only portable data is this session's event stream and usage counters.
// Rebuild the CLI's path-dependent metadata inside a new credential home.
export async function prepareCopilotConversation({
  home,
  conversationDir,
  workspaceDir,
  cliSessionId,
  model,
  secrets,
}) {
  const state = join(await realpath(home), 'session-state');
  const file = join(conversationDir, 'copilot.json');
  let usageBaseline, prior;
  if (cliSessionId) {
    const files = await readdir(conversationDir);
    if (files.length !== 1 || files[0] !== 'copilot.json') throw invalid();
    const bytes = await readCheckpointFile(file, limit);
    checkContent(bytes, secrets);
    const data = JSON.parse(decode(bytes));
    validate(data, model, cliSessionId);
    const dir = join(state, cliSessionId);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    for (const event of data.events) {
      if (event.type === 'session.start' || event.type === 'session.resume') {
        event.data.context = { cwd: workspaceDir };
      }
    }
    prior = data.events.map((event) => JSON.stringify(event)).join('\n') + '\n';
    await writeFile(join(dir, 'events.jsonl'), prior, privateFile);
    await writeFile(
      join(dir, 'workspace.yaml'),
      'id: ' +
        cliSessionId +
        '\ncwd: ' +
        JSON.stringify(workspaceDir) +
        '\nclient_name: github/cli\n',
      privateFile,
    );
    usageBaseline = data.usage;
    await unlink(file);
  }
  return {
    usageBaseline,
    async save(id, usage) {
      if (typeof id !== 'string' || !UUID.test(id) || (cliSessionId && id !== cliSessionId))
        throw invalid();
      const dir = join(state, id);
      if ((await realpath(dir)) !== dir || (await readdir(conversationDir)).length) throw invalid();
      const bytes = await readCheckpointFile(join(dir, 'events.jsonl'), limit);
      checkContent(bytes, secrets);
      const lines = decode(bytes);
      if (prior && (!lines.startsWith(prior) || !lines.slice(prior.length).trim())) throw invalid();
      const events = lines
        .trimEnd()
        .split('\n')
        .map((line) => JSON.parse(line));
      const data = { model, events, usage };
      validate(data, model, id);
      const portable = Buffer.from(JSON.stringify(data));
      if (portable.length > limit) throw invalid();
      checkContent(portable, secrets);
      await writeFile(file, portable, privateFile);
    },
  };
}
