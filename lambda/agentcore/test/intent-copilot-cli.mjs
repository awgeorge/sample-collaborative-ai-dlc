// Deterministic provider executable for the isolated-worker integration test.
// Use the worker's actual stdio relay, proxy and tool catalog.
import {
  statSync,
  readFileSync,
  existsSync,
  mkdirSync,
  appendFileSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const args = process.argv.slice(2);
const config = JSON.parse(
  readFileSync(
    args
      .find((a) => a.startsWith('--additional-mcp-config=@'))
      .slice('--additional-mcp-config=@'.length),
  ),
);
const relay = config.mcpServers.aidlc;
const workspace = relay.tools.includes('list_workspace');
const token = process.env.COPILOT_GITHUB_TOKEN;
if (
  !token ||
  process.env.AIDLC_INTENT_REFERENCE_DIR ||
  relay.env.AIDLC_INTENT_REFERENCE_DIR ||
  relay.env.COPILOT_GITHUB_TOKEN !== '' ||
  relay.env.AIDLC_INTENT_WORKSPACE_DIR ||
  process.env.AIDLC_INTENT_WORKSPACE_DIR ||
  relay.tools.length !==
    (existsSync('.aidlc/references/manifest.json') ? 4 : 3) + (workspace ? 5 : 0) ||
  !relay.tools.includes('ask_question') ||
  JSON.stringify(config).includes(token)
)
  process.exit(1);
const home = process.env.COPILOT_HOME;
const resume = args.find((a) => a.startsWith('--resume='))?.slice(9);
const sessionId = resume || randomUUID();
const dir = join(home, 'session-state', sessionId),
  file = join(dir, 'events.jsonl');
let prompt = '';
for await (const chunk of process.stdin) prompt += chunk;
const append = (type, data) => appendFileSync(file, JSON.stringify({ type, data }) + '\n');
if (!resume) {
  mkdirSync(dir, { recursive: true });
  append('session.start', { sessionId, context: { cwd: process.cwd() } });
} else {
  const events = readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .map((e) => JSON.parse(e));
  if (events[0].data.context.cwd !== process.cwd() || events[1].data.content !== 'first')
    process.exit(2);
  append('session.resume', { sessionId });
}
append('user.message', { content: resume ? 'second' : 'first' });
writeFileSync(join(home, 'debug.log'), token);
const manifest = '.aidlc/references/manifest.json';
const hasReference = existsSync(manifest);
const references = hasReference ? JSON.parse(readFileSync(manifest)).attachments : [];
const answerFile = references.find((item) => item.humanTaskId);
if (
  answerFile &&
  (!resume ||
    answerFile.questionIndex !== 0 ||
    !prompt.includes(answerFile.id) ||
    !prompt.includes('Files supplied with this answer') ||
    statSync(answerFile.path).mode & 0o222 ||
    readFileSync(answerFile.path, 'utf8') !== 'private answer reference' ||
    prompt.includes('private answer reference'))
)
  throw Error('invalid answer file');
if (hasReference) {
  const [reference] = references;
  if (
    !reference.path.endsWith('-sample_notes.txt') ||
    statSync(reference.path).mode & 0o222 ||
    readFileSync(reference.path, 'utf8') !== 'private issue reference' ||
    (!resume && !prompt.includes(reference.id)) ||
    prompt.includes('private issue reference')
  )
    throw Error('invalid references');
}
const digest = createHash('sha256').update(token).digest('hex');
append('fixture.observation', {
  digest,
  hasReference,
  hasAnswerFile: Boolean(answerFile),
  sessionId,
  answered: prompt.includes('main'),
  model: args[args.indexOf('--model') + 1],
  workspaceDir: process.cwd(),
});
console.log(
  JSON.stringify({ type: resume ? 'session.resume' : 'session.start', data: { sessionId } }),
);

const client = new Client({ name: 'fixture', version: '1.0.0' });
async function tool(name, input) {
  const result = await client.callTool({ name, arguments: input });
  if (result.isError) throw Error('tool failed: ' + name);
  return result.content[0]?.text;
}
try {
  await client.connect(new StdioClientTransport(relay));
  const { tools } = await client.listTools();
  if (tools.length !== relay.tools.length || tools.some(({ name }) => !relay.tools.includes(name)))
    throw Error('unexpected tools');
  if (workspace) {
    if (
      !args.includes('--deny-tool=write') ||
      !args.includes('--allow-tool=aidlc(write_workspace_file)')
    )
      throw Error('unexpected workspace policy');
    const { entries } = JSON.parse(await tool('list_workspace', {}));
    if (entries.includes('.aidlc/') || !entries.includes('readme'))
      throw Error('unexpected listing');
    const path = 'src/response.ts';
    if (resume) {
      const { untrustedText } = JSON.parse(await tool('read_workspace_file', { path }));
      if (untrustedText !== 'parked') throw Error('missing parked changes');
      await tool('delete_workspace_file', { path: 'scratch.txt' });
      await tool('write_workspace_file', {
        path,
        content: 'export const response: string = "answered on main";',
      });
      const preview = JSON.parse(await tool('run_workspace_checks', {}));
      if (preview.status !== 'passed' || preview.tests !== 1) throw Error('check preview failed');
    } else {
      await tool('write_workspace_file', { path, content: 'parked' });
      await tool('write_workspace_file', { path: 'scratch.txt', content: 'temporary' });
    }
  }
  for (const reference of references) {
    const output = await client.callTool({
      name: 'read_attachment',
      arguments: { attachmentId: reference.id },
    });
    if (
      output.isError ||
      JSON.parse(output.content[0].text).untrustedText !==
        (reference.humanTaskId ? 'private answer reference' : 'private issue reference') ||
      !args.includes('--deny-tool=read') ||
      !args.includes('--allow-tool=aidlc(read_attachment)')
    )
      throw Error('unsafe file access');
  }
  if (new URL(import.meta.url).searchParams.has('discovery')) {
    // The standalone image test pins Azure origins. Keep discovery offline.
    if (!prompt.length) throw Error('missing stage prompt');
  } else if (!resume)
    await tool('ask_question', {
      questions: [
        { text: 'Which branch?', type: 'single', options: [{ label: 'main' }, { label: 'other' }] },
      ],
    });
  else {
    await tool('send_output', { content: 'Resuming on main' });
    await tool('create_artifact', {
      id: 'draft',
      artifactType: workspace ? 'code-generation-plan' : 'plan',
      title: 'Draft',
      content: '# Plan',
    });
  }
} finally {
  await client.close();
}
console.log(
  JSON.stringify({
    type: 'session.usage_checkpoint',
    data: {
      accountingSnapshot: {
        modelMetrics: {
          'selected-model': { usage: { inputTokens: resume ? 35 : 20, outputTokens: 4 } },
        },
      },
    },
  }),
);
console.log(JSON.stringify({ type: 'result', sessionId, exitCode: 0 }));
