import { fork } from 'node:child_process';
import { checkTimeout, verifyCheckResult } from '../shared/platform/intent-checks.js';

// An independent process bounds compiler memory and wall time, including
// parsing time outside the guest's own instruction interrupt handler.
// The packaged worker and MCP proxy live in different directories. Resolve
// the fixed entry point from each bundle, never from tool arguments.
export function runIntentChecks(
  sources,
  { profile, runner = new URL('./checks/intent-check-runner.js', import.meta.url) } = {},
) {
  return new Promise((resolve) => {
    const child = fork(runner, {
      env: {},
      execArgv: ['--max-old-space-size=192'],
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      timeout: checkTimeout,
      killSignal: 'SIGKILL',
    });
    let result;
    child.once('message', (message) => {
      result = message;
    });
    child.once('error', () => child.kill('SIGKILL'));
    child.once('close', (code) => {
      if (code === 0 && result) {
        try {
          return resolve(verifyCheckResult(result));
        } catch {
          // The child has no authority to return any extra fields.
        }
      }
      resolve({ status: 'limit', tests: 0 });
    });
    child.send({ sources, profile }, (error) => {
      if (error) child.kill('SIGKILL');
    });
  });
}
