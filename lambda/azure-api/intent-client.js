import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { OrchestrationRuntimeStatus as Status } from 'durable-functions';
import { intentScope, intentKey } from '../shared/platform/intent-workflow.js';
import { lookup } from './durable-status.js';

export const intentOrchestrator = 'intent-run-v1';
export const intentWake = 'intent-changed-v1';
export const intentInstanceId = (scope) => 'intent-' + intentKey(scope);

export function intentRoute(taskHub) {
  if (
    !/^[A-Za-z][A-Za-z0-9]{2,44}$/.test(taskHub?.name ?? '') ||
    !/^[a-z0-9]{3,24}$/.test(taskHub?.account ?? '')
  )
    throw new TypeError('An intent task hub and storage account are required');
  return createHash('sha256')
    .update(JSON.stringify([intentOrchestrator, taskHub.name, taskHub.account]))
    .digest('hex');
}

export function createIntentClient({ client, taskHub, intent }) {
  const route = intentRoute(taskHub);
  if (client.taskHubName !== taskHub.name) return undefined;
  return {
    intentRoute: route,
    async signal({ id, name, executionId, runId, payload }) {
      const start = name === 'intent-start';
      if (
        (!start && !['intent-stage-completed', 'human-task-answered'].includes(name)) ||
        !id ||
        payload?.runId !== runId
      )
        return { accepted: false };
      const scope = intentScope({
        projectId: payload.projectId,
        intentId: executionId,
        orchestratorRunId: runId,
        route,
      });
      if (start && id !== intentKey(scope, name, null)) return { accepted: false };
      if (
        name === 'human-task-answered' &&
        (!payload.humanTaskId || id !== 'answer:' + executionId + ':' + payload.humanTaskId)
      )
        return { accepted: false };
      const active = async () => (await intent.status(scope)).state === 'RUNNING';
      if (!(await active())) return { accepted: true };
      const instanceId = intentInstanceId(scope);
      const matches = (status) =>
        status?.instanceId === instanceId &&
        status.name === intentOrchestrator &&
        isDeepStrictEqual(status.input, scope);
      const status = await lookup(client, instanceId);
      if (!status) {
        // Only the committed start may create an instance. A wake that beats
        // its start is retried and the first activity also sees its outcome.
        if (!start) return { accepted: false };
        const created = await client.startNew(intentOrchestrator, { instanceId, input: scope });
        return { accepted: created === instanceId };
      }
      if (!matches(status)) return { accepted: false };
      if (status.runtimeStatus === Status.Pending) return { accepted: start };
      if (status.runtimeStatus !== Status.Running) return { accepted: !(await active()) };
      if (start) return { accepted: true };
      // No callback tokens, answer bodies or stage results enter the hub.
      await client.raiseEvent(instanceId, intentWake, { id: intentKey(scope, 'wake', id) });
      const after = await lookup(client, instanceId);
      return {
        accepted: (matches(after) && after.runtimeStatus === Status.Running) || !(await active()),
      };
    },
  };
}
