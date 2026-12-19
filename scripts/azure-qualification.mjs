import { readDeploymentEvidence } from './azure-deployment-evidence.mjs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  dashboardApi,
  readDashboardApproval,
  readToken,
  verifyActiveRelease,
  verifyDashboard,
} from './azure-dashboard-smoke.mjs';
import { readPlatformJsonFile } from './platform-json.mjs';
import { exerciseRealtime } from './azure-qualification-realtime.mjs';

const usage = `npm run azure:qualify -- --binding smoke.json --file qualification.json [--deployment evidence.json [--require-isolation]] [--live]
Offline by default. --live exercises an approved disposable draft and posts and redacts a test message.`;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const identities = ['ownerUserId', 'viewerUserId', 'outsiderUserId'];
const ids = ['projectId', 'intentId', ...identities];
const keys = [
  'version',
  'purpose',
  'tenantId',
  'dashboardSha256',
  'intentReleaseSha256',
  'quorumReleaseSha256',
  ...ids,
];

async function plan({ file, binding, live }, env) {
  const approval = await readDashboardApproval(binding, env);
  const { value: scope, sha256 } = await readPlatformJsonFile(file, {
    kind: 'tenant qualification',
    code: 'INVALID_QUALIFICATION',
    maxBytes: 8192,
  });
  if (
    !scope ||
    scope.version !== 1 ||
    scope.purpose !== 'disposable-draft' ||
    Object.keys(scope).some((name) => !keys.includes(name)) ||
    ids.some((name) => typeof scope[name] !== 'string' || !uuid.test(scope[name])) ||
    new Set(identities.map((name) => scope[name])).size !== identities.length ||
    scope.tenantId !== env.AZURE_TENANT_ID ||
    scope.dashboardSha256 !== approval.sha256 ||
    scope.intentReleaseSha256 !== env.INTENT_APPROVED_SHA256 ||
    scope.quorumReleaseSha256 !== env.QUORUM_APPROVED_SHA256 ||
    ((live || env.AZURE_QUALIFICATION_APPROVED_SHA256 !== undefined) &&
      sha256 !== env.AZURE_QUALIFICATION_APPROVED_SHA256)
  )
    throw new Error('Invalid qualification approval');
  return { approval, scope, sha256 };
}

async function identify(api, expected) {
  const user = await api('auth/me');
  if (
    user.userId !== expected ||
    user.identitySource !== 'sso' ||
    user.identityProvider !== 'Microsoft Entra ID' ||
    !Array.isArray(user.groups) ||
    user.groups.length
  )
    throw new Error('Unexpected delegated identity');
}

async function inspect(api, scope, role) {
  const base = 'projects/' + scope.projectId;
  const project = await api(base);
  const owner = role === 'owner';
  if (
    project.id !== scope.projectId ||
    project.userRole !== role ||
    project.permissions?.read !== true ||
    project.permissions.write !== owner ||
    project.permissions.manage !== owner
  )
    throw new Error('Unexpected membership');
  const { intent } = await api(base + '/intents/' + scope.intentId + '?artifactContent=separate');
  if (
    intent.id !== scope.intentId ||
    intent.projectId !== scope.projectId ||
    intent.status !== 'DRAFT' ||
    intent.configurationPending !== true ||
    intent.draftCreatorId !== scope.ownerUserId ||
    intent.readOnly !== false ||
    !Number.isSafeInteger(intent.draftRevision) ||
    intent.draftRevision < 0
  )
    throw new Error('Expected the approved business draft');
  return intent.draftRevision;
}

async function denied(api, path, body) {
  const response = await api(path, { status: 403, body });
  if (
    response.code !== 'SPACE_FORBIDDEN' ||
    Object.keys(response).some((key) => !['code', 'error'].includes(key))
  )
    throw new Error('Expected a membership denial');
}

class QualificationError extends Error {}

// Keep all raw HTTP, websocket and filesystem errors inside this boundary.
export async function qualifyAzure(args, { env = process.env, fetcher, connect, timeout } = {}) {
  const checks = [];
  async function check(label, run) {
    try {
      const result = await run();
      checks.push(label);
      return result;
    } catch {
      throw new QualificationError('Azure qualification failed at ' + label);
    }
  }
  let values;
  try {
    ({ values } = parseArgs({
      args,
      options: {
        file: { type: 'string' },
        deployment: { type: 'string' },
        'require-isolation': { type: 'boolean' },
        binding: { type: 'string' },
        live: { type: 'boolean' },
      },
    }));
    if (
      !values.file ||
      !values.binding ||
      values.deployment === '' ||
      (values['require-isolation'] && !values.deployment) ||
      (env.AZURE_DEPLOYMENT_EVIDENCE_SHA256 !== undefined && !values.deployment)
    )
      throw new Error();
  } catch {
    throw new QualificationError(usage);
  }
  const { approval, scope, sha256 } = await check('tenant and release approvals', () =>
    plan(values, env),
  );
  const deployment =
    values.deployment &&
    (await check('seed and active host evidence', () =>
      readDeploymentEvidence(values, approval, env),
    ));
  const evidence = {
    stage: deployment ? 'deployment' : 'qualification',
    ...deployment,
    qualificationSha256: sha256,
    dashboardSha256: approval.sha256,
    intentReleaseSha256: scope.intentReleaseSha256,
    ...(scope.quorumReleaseSha256 && { quorumReleaseSha256: scope.quorumReleaseSha256 }),
    checks,
    cloudQualified: false,
  };
  if (!values.live) return { ...evidence, verified: false };

  const { frontend } = approval;
  const [ownerToken, viewerToken, outsiderToken] = await check('delegated API tokens', async () => {
    const tokens = await Promise.all(
      [
        env.AZURE_SMOKE_ACCESS_TOKEN_FILE,
        env.AZURE_QUALIFICATION_VIEWER_TOKEN_FILE,
        env.AZURE_QUALIFICATION_OUTSIDER_TOKEN_FILE,
      ].map((file) => readToken(file, frontend)),
    );
    if (new Set(tokens).size !== tokens.length) throw new Error('Expected distinct credentials');
    return tokens;
  });
  const dashboard = await verifyDashboard(approval, ownerToken, check, {
    env,
    fetcher,
    exact: true,
  });
  await check('owner Copilot consent', () => {
    if (!dashboard.copilotConnected) throw new Error('Expected owner consent');
  });

  const owner = dashboardApi(frontend, ownerToken, fetcher);
  const viewer = dashboardApi(frontend, viewerToken, fetcher);
  const outsider = dashboardApi(frontend, outsiderToken, fetcher);
  const project = 'projects/' + scope.projectId;
  const base = project + '/intents/' + scope.intentId;
  await check('Entra user mappings', async () => {
    await identify(owner, scope.ownerUserId);
    await identify(viewer, scope.viewerUserId);
    await identify(outsider, scope.outsiderUserId);
  });
  const revision = await check('space roles and draft ownership', async () => {
    const current = await inspect(owner, scope, 'owner');
    if (current !== (await inspect(viewer, scope, 'viewer'))) throw new Error('Draft changed');
    return current;
  });
  await check('nonmember isolation', async () => {
    await denied(outsider, project);
    await denied(outsider, base);
    await denied(outsider, base + '/realtime-token', {});
    await denied(outsider, base + '/realtime-connect', {});
  });
  await check('viewer write denial', () =>
    denied(viewer, base + '/discussions', { entityType: 'intent' }),
  );
  await exerciseRealtime({
    check,
    base,
    scope,
    frontend,
    owner,
    viewer,
    ownerToken,
    viewerToken,
    connect,
    timeout,
    cleanup: (path, input) => dashboardApi(frontend, ownerToken, fetcher)(path, input),
  });
  await check('unchanged draft and active releases', async () => {
    if (revision !== (await inspect(owner, scope, 'owner'))) throw new Error('Draft changed');
    await verifyActiveRelease(owner, env, true);
    if (deployment && Date.now() >= deployment.validUntil) throw new Error('Expired evidence');
  });
  return {
    ...evidence,
    verifiedAt: new Date().toISOString(),
    assetsVerified: dashboard.assetsVerified,
    verified: true,
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--help') console.log(usage);
  else {
    try {
      console.log(JSON.stringify(await qualifyAzure(args), null, 2));
    } catch (error) {
      console.error(
        error instanceof QualificationError ? error.message : 'Azure qualification failed',
      );
      process.exitCode = 1;
    }
  }
}
