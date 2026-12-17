import { spawn } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import {
  boundedQuorumResult,
  isPinnedQuorumModel,
  isQuorumPrompt,
} from '../../shared/platform/quorum-model.js';
import { createCopilotCredentialSession } from './copilot-credentials.js';

// One machine-to-machine turn. No repository, MCP registration, resumption,
// permission grants or tool surface. The installed CLI reads piped stdin.
const args = [
  '--no-auto-update',
  '--no-custom-instructions',
  '--no-ask-user',
  '--no-remote',
  '--no-remote-export',
  '--no-bash-env',
  '--disable-builtin-mcps',
  // In the pinned CLI an empty list restores the default tools. Restrict
  // the list to the one tool disabled independently by --no-ask-user.
  '--available-tools=ask_user',
  '--deny-tool=shell',
  '--deny-tool=write',
  '--deny-tool=read',
  '--deny-tool=url',
  '--deny-tool=memory',
  '--secret-env-vars=COPILOT_GITHUB_TOKEN',
  '--disallow-temp-dir',
  '--no-color',
  '--output-format=json',
  '--stream=on',
  '--max-ai-credits=30',
  '--max-autopilot-continues=0',
  '--trust-folder',
];

function parseTurn(bytes, model) {
  // Only the complete assistant message is content. Deltas, reasoning and
  // the final result event must never be concatenated into the document.
  let text;
  let complete = false;
  const output = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  for (const line of output.matchAll(/[^\n]+/g)) {
    if (!line[0].trim()) continue;
    const { type, data, exitCode } = JSON.parse(line[0]);
    if (
      complete ||
      typeof type !== 'string' ||
      type.startsWith('tool.') ||
      type === 'session.error' ||
      type === 'session.resume' ||
      type === 'session.model_change' ||
      (type === 'model.call_finished' && data?.outcome !== 'success') ||
      (type === 'model.call_final_result' && data?.result !== 'success') ||
      (type === 'session.mcp_servers_loaded' &&
        data?.servers?.some((server) => server.status !== 'disabled')) ||
      data?.toolRequests?.length ||
      (data?.model && data.model !== model)
    )
      return { ok: false };
    if (type === 'assistant.message') {
      if (text !== undefined || typeof data?.content !== 'string') return { ok: false };
      text = data.content;
    }
    if (type === 'result') {
      if (exitCode !== 0) return { ok: false };
      complete = true;
    }
  }
  return boundedQuorumResult({ ok: complete, text });
}

// This runs only inside a disposable Linux worker. The stage capture helper
// merges the engine environment and can log stderr, neither is safe here.
function capture({ command, model, prompt, cwd, env, signal }) {
  return new Promise((resolve) => {
    signal.throwIfAborted();
    const child = spawn(command, [...args, '--model', model], {
      cwd,
      env,
      detached: true,
      shell: false,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const chunks = [];
    let size = 0;
    let failed = false;
    const killGroup = () => {
      if (!child.pid) return;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch (error) {
        if (error.code !== 'ESRCH') failed = true;
      }
    };
    const cancel = () => {
      failed = true;
      killGroup();
      child.stdin.destroy();
      child.stdout.destroy();
    };
    signal.addEventListener('abort', cancel, { once: true });
    child.once('error', cancel);
    child.stdin.once('error', cancel);
    child.stdout.once('error', cancel);
    child.stdout.on('data', (chunk) => {
      // Includes JSON framing, the echoed input and streaming events.
      size += chunk.length;
      if (size > 8 * 1024 * 1024) cancel();
      else chunks.push(chunk);
    });
    // A descendant holding a pipe open must not outlive the direct child.
    child.once('exit', killGroup);
    child.once('close', (code) => {
      signal.removeEventListener('abort', cancel);
      resolve(!failed && code === 0 ? Buffer.concat(chunks) : null);
    });
    child.stdin.end(prompt);
  });
}

export async function runQuorumCopilot({ command, root, pathValue, lease, model, prompt, signal }) {
  let session;
  try {
    if (
      !path.isAbsolute(command) ||
      !isPinnedQuorumModel(model) ||
      !isQuorumPrompt(prompt) ||
      lease.expiresAt > Date.now() + 300_000 ||
      signal.aborted
    )
      return { ok: false };
    session = await createCopilotCredentialSession({ lease, root, pathValue });
    const env = session.env;
    const cwd = path.join(env.HOME, 'work');
    await mkdir(cwd, { mode: 0o700 });
    const stop = AbortSignal.any([signal, session.signal]);
    const output = await capture({
      command,
      model,
      prompt,
      cwd,
      signal: stop,
      env: { ...env, TMPDIR: env.HOME, ...session.credentialEnvironment },
    });
    if (!output || stop.aborted) return { ok: false };
    const result = parseTurn(output, model);
    session.assertAvailable();
    if (result.text?.includes(lease.material.value)) return { ok: false };
    return result;
  } catch {
    return { ok: false };
  } finally {
    await session?.release();
  }
}
