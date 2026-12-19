import { isCodeGenerationStage } from '../stage-loopback.js';
import { createHash } from 'node:crypto';
import { supportedCheckProfile } from './intent-checks.js';
import { checkpointLimit } from './intent-checkpoint.js';

export const intentSessionLimit = checkpointLimit + 1024 * 1024;

// Sign a domain-separated digest. No credential or workspace bytes go to
// the signer. A poll proof cannot authorize work, even in the same session.
export function intentSessionProof(operation, challenge, body) {
  if (
    !['start', 'result', 'check'].includes(operation) ||
    typeof challenge !== 'string' ||
    !/^[a-f0-9]{64}$/.test(challenge)
  )
    throw new TypeError('Invalid intent session proof');
  return Buffer.from(
    [
      'aidlc.intent.session.v1',
      operation,
      challenge,
      createHash('sha256').update(body).digest('hex'),
    ].join('\n'),
  );
}

export function intentEndpoints({ engineEndpoint, modelEndpoint, mcpEndpoint, copilotEndpoint }) {
  if ((modelEndpoint === undefined) === (copilotEndpoint === undefined))
    throw new TypeError('Choose one pinned intent inference provider');
  const provider =
    copilotEndpoint === undefined
      ? { modelEndpoint }
      : { copilotEndpoint: requireCopilotEndpoint(copilotEndpoint) };
  const endpoints = { engineEndpoint, ...provider, mcpEndpoint };
  for (const endpoint of Object.values(endpoints)) {
    const url = new URL(endpoint);
    if (
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.href !== endpoint
    )
      throw new TypeError('A fixed HTTPS intent worker endpoint is required');
  }
  return endpoints;
}

export function requireCopilotEndpoint(endpoint) {
  const url = new URL(endpoint);
  if (url.protocol !== 'https:' || url.origin + '/api/intent/copilot' !== endpoint)
    throw new TypeError('A fixed private Copilot redemption URL is required');
  return endpoint;
}

// The gateway independently intersects this set with the stage's allowed
// operations. No direct repository, shell, URL or built-in GitHub tools.
export const governedTools = Object.freeze(['ask_question', 'create_artifact', 'send_output']);

// The hosted author may request an input by ID. This never enables the
// CLI's built-in reader or changes the shared AWS tool catalog.
export const issueTool = 'read_attachment';
const fileTools = Object.freeze([
  'list_workspace',
  'read_workspace_file',
  'write_workspace_file',
  'delete_workspace_file',
]);
export const checksTool = 'run_workspace_checks';
export const workspaceTools = Object.freeze([...fileTools, checksTool]);
export const planTool = 'request_plan_approval';

// Only newly pinned GitHub plans can confer workspace authority. Derive
// this independently at dispatch and for every private gateway request.
export function intentWorkspaceMode(plan, stage) {
  if (plan.githubWorkspace !== 1 || !plan.github?.length || !isCodeGenerationStage(stage)) return;
  const mode = stage.policy?.planApproval === 'required' ? 'approval' : 'edit';
  return plan.github.every((binding) => supportedCheckProfile(binding.checks))
    ? 'checked-' + mode
    : mode;
}

export const requiresPlan = (mode) => mode === 'approval' || mode === 'checked-approval';
export const governedStageTools = (hasFiles, mode) => [
  ...governedTools,
  ...(hasFiles ? [issueTool] : []),
  ...(requiresPlan(mode) ? [planTool] : []),
  ...(mode === 'edit' || mode === 'approval' ? fileTools : []),
  ...(mode === 'checked-edit' || mode === 'checked-approval' ? workspaceTools : []),
];
export const issueToolSchema = (z) => ({
  attachmentId: z.string().uuid(),
  offset: z
    .number()
    .int()
    .nonnegative()
    .max(5 * 1024 * 1024)
    .optional(),
});
