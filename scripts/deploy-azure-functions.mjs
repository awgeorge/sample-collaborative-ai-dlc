import { WorkloadIdentityCredential } from '@azure/identity';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { functionTargets, releaseDirectory } from './package-azure-functions.mjs';

const management = 'https://management.azure.com';
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const readJson = async (file) => JSON.parse(await readFile(file, 'utf8'));

export function deploymentSites(binding) {
  const { prefix, subscription_id, tenant_id, client_id, sites } = binding;
  if (
    ![subscription_id, tenant_id, client_id].every(
      (id) => typeof id === 'string' && uuid.test(id),
    ) ||
    !/^[a-z][a-z0-9]{5,15}$/.test(prefix) ||
    Object.keys(sites).length !== functionTargets.length
  )
    throw new Error('Invalid Quorum deployment binding');
  const group = '/subscriptions/' + subscription_id + '/resourceGroups/' + prefix + '-platform';
  return functionTargets.map((target) => {
    const suffix = target.slice('azure-'.length);
    const id = group + '/providers/Microsoft.Web/sites/' + prefix + '-' + suffix;
    if (sites[target]?.toLowerCase() !== id.toLowerCase())
      throw new Error('Unexpected deployment site for ' + target);
    const identity =
      group +
      '/providers/Microsoft.ManagedIdentity/userAssignedIdentities/' +
      prefix +
      '-' +
      (suffix === 'api' ? 'control' : suffix);
    return { target, id, identity };
  });
}

function federatedCredential(binding, env) {
  if (
    env.AZURE_SUBSCRIPTION_ID !== binding.subscription_id ||
    env.AZURE_TENANT_ID !== binding.tenant_id ||
    env.AZURE_CLIENT_ID !== binding.client_id ||
    !env.AZURE_FEDERATED_TOKEN_FILE ||
    env.AZURE_KUBERNETES_TOKEN_PROXY
  )
    throw new Error('Expected the deployment workload identity and explicit subscription');
  return new WorkloadIdentityCredential({
    tenantId: binding.tenant_id,
    clientId: binding.client_id,
    federatedTokenFilePath: env.AZURE_FEDERATED_TOKEN_FILE,
    authorityHost: 'https://login.microsoftonline.com',
  });
}

// Discover SCM only from the authenticated resource. Never follow a custom
// hostname, redirect or a status URL returned by the upload endpoint.
function scmHost({ id, identity, target }, site) {
  const { properties: app } = site;
  const hostname = app.defaultHostName;
  const scm = hostname?.replace('.', '.scm.');
  const config = app.functionAppConfig;
  const auth = config?.deployment?.storage?.authentication;
  const identities = Object.keys(site.identity?.userAssignedIdentities ?? {});
  if (
    site.id?.toLowerCase() !== id.toLowerCase() ||
    app.state !== 'Stopped' ||
    app.publicNetworkAccess !== 'Disabled' ||
    !app.httpsOnly ||
    !/^[a-z0-9-]+(?:\.[a-z0-9-]+)?\.azurewebsites\.net$/.test(hostname) ||
    !Array.isArray(app.enabledHostNames) ||
    !app.enabledHostNames.includes(scm) ||
    config?.runtime?.name !== 'node' ||
    config.runtime.version !== '22' ||
    auth?.type !== 'UserAssignedIdentity' ||
    auth.userAssignedIdentityResourceId?.toLowerCase() !== identity.toLowerCase() ||
    site.identity?.type !== 'UserAssigned' ||
    identities.length !== 1 ||
    identities[0].toLowerCase() !== identity.toLowerCase()
  )
    throw new Error('Expected the stopped private Flex site and identity for ' + target);
  return scm;
}

export async function deployAzureFunctions({
  binding,
  digests,
  directory = releaseDirectory,
  env = process.env,
  credential,
  fetcher = fetch,
  wait = sleep,
  log = console.log,
}) {
  const sites = deploymentSites(binding);
  // Verify the entire approved set before authentication, and upload the
  // same bytes even if another process replaces the files during deployment.
  for (const site of sites) {
    site.bytes = await readFile(path.join(directory, site.target, 'released-package.zip'));
    if (createHash('sha256').update(site.bytes).digest('hex') !== digests[site.target])
      throw new Error('Unapproved Functions package for ' + site.target);
  }
  const issuer = credential ?? federatedCredential(binding, env);
  const signal = AbortSignal.timeout(15 * 60 * 1000);
  async function request(url, bytes) {
    const { token } = await issuer.getToken(management + '/.default', { abortSignal: signal });
    return fetcher(url, {
      method: bytes ? 'POST' : 'GET',
      redirect: 'error',
      signal,
      headers: {
        Authorization: 'Bearer ' + token,
        ...(bytes && { 'Content-Type': 'application/zip' }),
      },
      body: bytes,
    });
  }
  const arm = (site, suffix = '') =>
    request(management + site.id + suffix + '?api-version=2025-05-01');
  async function check(site) {
    const response = await arm(site);
    if (!response.ok) throw new Error('Site check failed for ' + site.target);
    return scmHost(site, await response.json());
  }
  for (const site of sites) await check(site);
  for (const site of sites) {
    const host = await check(site);
    log('Submitting ' + site.target);
    const result = await request(
      'https://' + host + '/api/publish?type=zip&remoteBuild=false',
      site.bytes,
    );
    if (result.status !== 202) throw new Error('OneDeploy rejected ' + site.target);
    const body = (await result.text()).trim();
    const operation = body.startsWith('"') ? JSON.parse(body) : body;
    if (!uuid.test(operation)) throw new Error('Missing OneDeploy operation ID');
    log(site.target + ' operation ' + operation);
    for (;;) {
      await wait(3000, undefined, { signal });
      const response = await arm(site, '/deploymentStatus/' + operation);
      if (!response.ok) throw new Error('Unable to verify ' + site.target);
      const { properties } = await response.json();
      if (properties.deploymentId !== operation) throw new Error('Mismatched deployment ID');
      if (properties.status === 'RuntimeSuccessful') break;
      if (
        ![
          'BuildRequestReceived',
          'BuildPending',
          'BuildInProgress',
          'BuildSuccessful',
          'StartPolling',
          'RuntimeStarting',
        ].includes(properties.status)
      )
        throw new Error('Deployment requires review for ' + site.target);
    }
    await check(site);
    log('Verified ' + site.target);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [mode, targets, approval, ...extra] = process.argv.slice(2);
  if (mode !== '--publish-stopped' || !targets || !approval || extra.length)
    throw new Error(
      'Usage: deploy-azure-functions.mjs --publish-stopped <quorum_deployment.json> <approved-sha256.json>',
    );
  try {
    await deployAzureFunctions({
      binding: await readJson(targets),
      digests: await readJson(approval),
    });
  } catch {
    // Never expose SDK errors, request headers or deployment response bodies.
    console.error(
      'Functions release stopped. Check the approved inputs, target state and any submitted operations before retrying.',
    );
    process.exitCode = 1;
  }
}
