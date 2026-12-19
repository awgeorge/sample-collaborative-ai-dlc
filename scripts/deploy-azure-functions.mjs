import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { quorumTaskHub } from '../lambda/azure-api/config.js';
import {
  functionTargets,
  intentFunctionTargets,
  releaseDirectory,
} from './package-azure-functions.mjs';
import { federatedCredential, management, releaseGroup, uuid } from './azure-release-identity.mjs';

const readJson = async (file) => JSON.parse(await readFile(file, 'utf8'));

export function deploymentSite(binding, target) {
  const group = releaseGroup(binding);
  const suffix = target.slice('azure-'.length);
  const id = group + '/providers/Microsoft.Web/sites/' + binding.prefix + '-' + suffix;
  const identity =
    group +
    '/providers/Microsoft.ManagedIdentity/userAssignedIdentities/' +
    binding.prefix +
    '-' +
    (suffix === 'api' ? 'control' : suffix);
  return { target, id, identity };
}

export function deploymentSites(binding, targets = functionTargets) {
  const { sites } = binding;
  if (Object.keys(sites).length !== targets.length)
    throw new Error('Invalid Quorum deployment binding');
  return targets.map((target) => {
    const site = deploymentSite(binding, target);
    if (sites[target]?.toLowerCase() !== site.id.toLowerCase())
      throw new Error('Unexpected deployment site for ' + target);
    return site;
  });
}

// Discover SCM only from the authenticated resource. Never follow a custom
// hostname, redirect or a status URL returned by the upload endpoint.
export function scmHost({ id, identity, target }, site, state = 'Stopped') {
  const { properties: app } = site;
  const hostname = app.defaultHostName;
  const scm = hostname?.replace('.', '.scm.');
  const config = app.functionAppConfig;
  const auth = config?.deployment?.storage?.authentication;
  const identities = Object.keys(site.identity?.userAssignedIdentities ?? {});
  if (
    site.id?.toLowerCase() !== id.toLowerCase() ||
    app.state !== state ||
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

export function deploymentOutcome(properties, operation) {
  if (properties?.deploymentId !== operation) throw new Error('Mismatched deployment ID');
  if (properties.status === 'RuntimeSuccessful') return true;
  if (['BuildFailed', 'BuildAborted', 'RuntimeFailed'].includes(properties.status)) return false;
}

// A null ID records the interval between authorizing the POST and durably
// capturing its response. Never guess which operation belongs to that ZIP.
export function validateOperations(operations, complete = false, targets = functionTargets) {
  if (
    !Array.isArray(operations) ||
    operations.length > targets.length ||
    (complete && operations.length !== targets.length) ||
    !operations.every(
      (entry, i) =>
        entry?.target === targets[i] &&
        Object.keys(entry).length === 2 &&
        ((typeof entry.operation === 'string' && uuid.test(entry.operation)) ||
          (!complete && i === operations.length - 1 && entry.operation === null)),
    )
  )
    throw new Error('Invalid OneDeploy checkpoints');
}

// Use the controller's Durable binding parser even while dispatch is disabled.
// An alternate provider or connection could otherwise hide active instances.
export function verifyDrainRoute(target, settings, verifier, origins) {
  const api = target === 'azure-api';
  const username = verifier.prefix + (api ? '-control' : '-quorum');
  const database =
    'postgres://' + username + '@' + verifier.database_host + '/' + verifier.database_name;
  const hub = api
    ? quorumTaskHub(settings ?? {}, verifier.partition_count)
    : { name: settings?.QUORUM_HUB_NAME, account: settings?.QUORUM_STORAGE_ACCOUNT };
  if (
    settings?.AZURE_QUORUM_ENABLED !== 'false' ||
    !origins.includes(settings.QUORUM_SESSION_POOL_ORIGIN) ||
    settings.AZURE_POSTGRES_URL !== database ||
    hub.name !== verifier.hub_name ||
    hub.account !== verifier.storage_account
  )
    throw new Error('Unverified restored route for ' + target);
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
  completed = false,
  resume = [],
  supersede = [],
  checkpoint = async () => {},
  verifyInventory,
  verifyIntentSite,
  restorePool,
  verifyDrain,
  verifier,
  preview = false,
  reconcile = false,
  replacedAttempts = [],
}) {
  const targets = verifyIntentSite ? intentFunctionTargets : functionTargets;
  const sites = deploymentSites(binding, targets);
  validateOperations(resume, completed, targets);
  validateOperations(supersede, false, targets);
  if (
    (restorePool || verifyDrain || verifier || preview || reconcile) &&
    (!verifier || typeof verifyDrain !== 'function')
  )
    throw new Error('Expected a Quorum drain verifier');
  if (reconcile) {
    if (!resume.length || !supersede.length || restorePool || preview)
      throw new Error('Expected two deployment histories for ZIP reconciliation');
  } else if (resume.length && supersede.length) throw new Error('Conflicting deployment attempts');
  if (resume.at(-1)?.operation === null || supersede.at(-1)?.operation === null)
    throw new Error('Unresolved OneDeploy submission');
  // Verify the entire approved set before authentication, and upload the
  // same bytes even if another process replaces the files during deployment.
  for (const site of sites) {
    site.bytes = await readFile(path.join(directory, site.target, 'released-package.zip'));
    if (createHash('sha256').update(site.bytes).digest('hex') !== digests[site.target])
      throw new Error('Unapproved Functions package for ' + site.target);
  }
  const issuer = credential ?? federatedCredential(binding, env);
  const signal = AbortSignal.timeout((verifyDrain ? 30 : 15) * 60 * 1000);
  async function request(url, { method = 'GET', bytes, beforeSend } = {}) {
    const { token } = await issuer.getToken(management + '/.default', { abortSignal: signal });
    if (beforeSend) await beforeSend();
    return fetcher(url, {
      method,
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
  async function readSettings(site) {
    // The list operation is a read-only POST. Never log or retain settings.
    const result = await request(
      management + site.id + '/config/appsettings/list?api-version=2025-05-01',
      { method: 'POST' },
    );
    if (!result.ok) throw new Error('Site settings unavailable for ' + site.target);
    return (await result.json()).properties;
  }
  async function check(site) {
    const response = await arm(site);
    if (!response.ok) throw new Error('Site check failed for ' + site.target);
    const resource = await response.json();
    const host = scmHost(site, resource);
    if (verifyIntentSite) verifyIntentSite(site.target, resource, await readSettings(site));
    return host;
  }
  async function successful(site, operation) {
    for (;;) {
      await wait(3000, undefined, { signal });
      const response = await arm(site, '/deploymentStatus/' + operation);
      if (!response.ok) throw new Error('Unable to verify ' + site.target);
      const { properties } = await response.json();
      const outcome = deploymentOutcome(properties, operation);
      if (outcome !== undefined) return outcome;
      if (preview || reconcile)
        throw new Error('Outstanding OneDeploy operation for ' + site.target);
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
  }

  async function stopped() {
    for (const site of sites) await check(site);
  }
  async function verifyRoutes({ allowed = [binding.pool_origin], expected } = {}) {
    const routes = {};
    for (const site of sites) {
      if (site.target === 'azure-broker') continue;
      const settings = await readSettings(site);
      verifyDrainRoute(
        site.target,
        settings,
        verifier,
        expected ? [expected[site.target]] : allowed,
      );
      routes[site.target] = settings.QUORUM_SESSION_POOL_ORIGIN;
    }
    return routes;
  }
  async function verifyDrainedSites(expected) {
    const drain = await verifyDrain();
    // A long inventory or status scan can outlive a host change.
    await stopped();
    await verifyRoutes({ expected });
    return drain;
  }
  // Only the tail can still be in flight. Recheck the whole prefix before
  // skipping any upload or replacing a partial release with a rollback.
  async function verifyHistory(entries, complete) {
    const verified = [];
    for (const [i, entry] of entries.entries()) {
      const site = sites[i];
      const done = await successful(site, entry.operation);
      await check(site);
      if (!done && (complete || i !== entries.length - 1))
        throw new Error('Inconsistent deployment history for ' + site.target);
      if (done) {
        verified.push(entry);
        log('Verified ' + site.target);
      }
    }
    return verified;
  }
  await stopped();
  for (const attempt of replacedAttempts) {
    validateOperations(attempt);
    const site = sites[attempt.length - 1];
    const operation = attempt.at(-1)?.operation;
    if (!reconcile || !operation || (await successful(site, operation)))
      throw new Error('Unverified OneDeploy retry in Quorum journal');
    await check(site);
  }
  await verifyHistory(supersede, false);
  const operations = await verifyHistory(resume, completed);
  if (reconcile) {
    // Never fill a gap or retry a failed tail during journal repair.
    await verifyRoutes();
    return verifyDrainedSites();
  }
  if (restorePool) {
    const readiness = await restorePool(verifyDrainedSites, verifyRoutes);
    if (preview) return readiness;
  } else if (verifyDrain) {
    // ZIP-only recovery uses the already restored destination. Verify it
    // before probing the hub, then recheck it after each drain scan.
    await verifyRoutes();
  }
  // A smoke check must supply a complete successful history. Always
  // return or throw before the first possible OneDeploy submission.
  if (preview) {
    if (!completed || restorePool) throw new Error('Expected a Quorum restoration preview');
    return verifyDrainedSites();
  }
  for (const site of sites.slice(operations.length)) {
    await verifyInventory?.();
    const { target } = site;
    const host = await check(site);
    log('Submitting ' + target);
    const result = await request('https://' + host + '/api/publish?type=zip&remoteBuild=false', {
      method: 'POST',
      bytes: site.bytes,
      beforeSend: async () => {
        // Check before the submission marker. Never delay recording an
        // accepted ID or leave a null marker for a failed drain check.
        if (verifyDrain) await verifyDrainedSites();
        if (verifyIntentSite) {
          await verifyInventory?.();
          await stopped();
        }
        await checkpoint([...operations, { target, operation: null }]);
      },
    });
    if (result.status !== 202) throw new Error('OneDeploy rejected ' + target);
    const body = (await result.text()).trim();
    const operation = body.startsWith('"') ? JSON.parse(body) : body;
    if (typeof operation !== 'string' || !uuid.test(operation))
      throw new Error('Missing OneDeploy operation ID');
    log(target + ' operation ' + operation);
    operations.push({ target, operation });
    await checkpoint([...operations]);
    if (!(await successful(site, operation)))
      throw new Error('Deployment requires review for ' + target);
    await check(site);
    log('Verified ' + target);
  }
  // A site checked early on can change while the other ZIPs are deployed.
  await verifyInventory?.();
  if (verifyDrain) await verifyDrainedSites();
  else await stopped();
  return operations;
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
