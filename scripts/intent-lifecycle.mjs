import { setTimeout as sleep } from 'node:timers/promises';
import { management } from './azure-release-identity.mjs';
import { intentTaskHub, azureIntentLaunchConfiguration } from '../lambda/azure-api/config.js';
import {
  deploymentOutcome,
  deploymentSite,
  deploymentSites,
  scmHost,
} from './deploy-azure-functions.mjs';
import { intentFunctionTargets } from './package-azure-functions.mjs';

const registrations = {
  broker: ['intent-copilot-redemption'],
  gateway: ['intent-engine', 'intent-mcp'],
  controller: ['intent-run-v1', 'intent-step-v1', 'intent-signals', 'intent-workers'],
};

// All destinations come from the approved resource group. Do not follow
// response URLs, read function keys or include ARM bodies in diagnostics.
export function intentSiteControls({
  binding,
  source,
  request,
  verifyHost,
  approvedHash,
  wait = sleep,
}) {
  const sites = deploymentSites(binding, intentFunctionTargets).map((site) => {
    const role = site.target.slice('azure-intent-'.length);
    return { ...site, role, flag: 'AZURE_INTENT_' + role.toUpperCase() + '_ENABLED' };
  });
  async function arm(site, suffix = '', method = 'GET', properties, beforeWrite) {
    const signal = AbortSignal.timeout(60000);
    const { token } = await request.credential.getToken(management + '/.default', {
      abortSignal: signal,
    });
    if (beforeWrite) await beforeWrite();
    const response = await request.fetcher(
      management + site.id + suffix + '?api-version=2025-05-01',
      {
        method,
        signal,
        redirect: 'error',
        cache: 'no-store',
        headers: {
          Authorization: 'Bearer ' + token,
          ...(properties && { 'Content-Type': 'application/json' }),
        },
        body: properties ? JSON.stringify({ properties }) : undefined,
      },
    );
    if (!response.ok) throw new Error('Intent host operation failed for ' + site.role);
    if (!beforeWrite) return response.json();
  }

  // The dashboard belongs to the separate API release. Inspect only. Never
  // start it, change its settings, or put its ARM response in the journal.
  async function verifyDashboard(active) {
    if (!binding.dashboard) return;
    const site = deploymentSite(binding, 'azure-api');
    const resource = await arm(site);
    const state = resource.properties?.state;
    scmHost(site, resource, active && state === 'Running' ? 'Running' : 'Stopped');
    const live = (await arm(site, '/config/appsettings/list', 'POST')).properties;
    const controller = binding.settings['azure-intent-controller'];
    const hub = intentTaskHub(controller);
    const expected = {
      ...binding.dashboard,
      PLATFORM_PROVIDER: 'azure',
      AZURE_CONTROL_CLIENT_ID: controller.AZURE_CONTROL_CLIENT_ID,
      ENTRA_TENANT_ID: binding.tenant_id,
      AZURE_POSTGRES_URL: controller.AZURE_POSTGRES_URL.replace('-intent-controller@', '-control@'),
      AZURE_BLOB_ENDPOINT: controller.AZURE_BLOB_ENDPOINT,
      AZURE_RUNTIME_PROFILE: controller.AZURE_RUNTIME_PROFILE,
      AZURE_WORKFLOW_VERSION: controller.AZURE_WORKFLOW_VERSION,
      COPILOT_OAUTH_CLIENT_ID: binding.settings['azure-intent-broker'].COPILOT_OAUTH_CLIENT_ID,
      AZURE_INTENT_START_ENABLED: 'true',
      INTENT_RELEASE_SHA256: approvedHash,
      INTENT_HUB_NAME: hub.name,
      INTENT_STORAGE_ACCOUNT: hub.account,
      ...(controller.INTENT_GITHUB_REPOSITORIES && {
        INTENT_GITHUB_REPOSITORIES: controller.INTENT_GITHUB_REPOSITORIES,
      }),
    };
    if (
      !live ||
      Object.entries(expected).some(([key, value]) => live[key] !== value) ||
      Object.keys(live).some(
        (key) =>
          /^(?:AZURE_INTENT_|INTENT_|IntentStorage|QuorumStorage$|QuorumStorage__accountName|AZURE_COPILOT_|COPILOT_OAUTH_)/i.test(
            key,
          ) && !Object.hasOwn(expected, key),
      )
    )
      throw new Error('Dashboard launch profile does not match the intent release');
    // Exercise the same parser used at cold start, including hub separation.
    azureIntentLaunchConfiguration(live, request.credential);
    return state === 'Running';
  }

  async function inspect(site, polling = false) {
    const resource = await arm(site);
    const state = resource.properties?.state;
    if (polling && ['Starting', 'Stopping'].includes(state)) return;
    if (!['Running', 'Stopped'].includes(state)) throw new Error('Unsettled intent host state');
    scmHost(site, resource, state);
    const settings = (await arm(site, '/config/appsettings/list', 'POST')).properties;
    const flag = settings?.[site.flag];
    const running = state === 'Running';
    if (!['true', 'false'].includes(flag) || (running && flag !== 'true'))
      throw new Error('Inconsistent intent activation flag');
    // A rollback retry may already have switched the stopped controller.
    const route =
      site.role === 'controller' && settings.INTENT_SESSION_POOL_ORIGIN !== binding.pool_origin
        ? source
        : binding;
    if (site.role === 'controller' && running && route.pool_origin !== source.pool_origin)
      throw new Error('Unexpected running intent route');
    verifyHost(route, site.target, resource, { ...settings, [site.flag]: 'false' });
    return { running, enabled: flag === 'true', route };
  }

  async function checkFunctions(site) {
    const data = await arm(site, '/functions');
    if (!Array.isArray(data.value) || data.nextLink)
      throw new Error('Incomplete intent registration inventory');
    const expected = registrations[site.role];
    if (data.value.length === 0) return false;
    return (
      data.value.length === expected.length &&
      expected.every((name) =>
        data.value.some(
          (entry) =>
            entry.id?.toLowerCase() === (site.id + '/functions/' + name).toLowerCase() &&
            entry.properties?.isDisabled === false,
        ),
      )
    );
  }

  async function settled(site, running, enabled, route) {
    for (let i = 0; i < 30; i++) {
      const current = await inspect(site, true);
      if (
        current?.running === running &&
        current.enabled === enabled &&
        current.route === route &&
        (!running || (await checkFunctions(site)))
      )
        return current;
      await wait(2000);
    }
    throw new Error('Intent site did not reach the requested state');
  }

  // A full inventory scan may take longer than a site transition. Check
  // again immediately before sending credentials and a replacement map.
  function guardSite(site, before, guard) {
    return async () => {
      await guard();
      const after = await inspect(site);
      if (
        after.running !== before.running ||
        after.enabled !== before.enabled ||
        after.route !== before.route
      )
        throw new Error('Intent site changed during drain verification');
    };
  }

  async function configure(site, before, route, enabled, guard) {
    if (before.running) throw new Error('Controller or peer is still running');
    await arm(
      site,
      '/config/appsettings',
      'PUT',
      { ...route.settings[site.target], [site.flag]: String(enabled) },
      guardSite(site, before, guard),
    );
    return settled(site, false, enabled, route);
  }

  async function stop(guard) {
    // Disable the only dispatcher before taking either peer away.
    for (const site of sites.toReversed()) {
      let current = await inspect(site);
      if (current.running) {
        await arm(site, '/stop', 'POST', undefined, guardSite(site, current, guard));
        current = await settled(site, false, true, current.route);
      }
      if (current.enabled) await configure(site, current, current.route, false, guard);
    }
    await verifySites(false);
  }

  async function verifySites(active) {
    for (const site of sites) {
      const state = await inspect(site);
      if (active !== undefined && (state.running !== active || state.enabled !== active))
        throw new Error('Unexpected intent host state');
      if (active && (state.route !== binding || !(await checkFunctions(site))))
        throw new Error('Intent function registration mismatch');
    }
  }

  async function verifyOperations(operations, partial = false) {
    for (const [index, { operation }] of operations.entries()) {
      const status = (await arm(sites[index], '/deploymentStatus/' + operation)).properties;
      const outcome = deploymentOutcome(status, operation);
      if (outcome !== true && !(partial && outcome === false && index === operations.length - 1))
        throw new Error('Unverified intent deployment operation');
    }
  }

  async function start(guard) {
    for (const site of sites) {
      let current = await inspect(site);
      if (current.route !== binding) throw new Error('Unexpected activation route');
      if (!current.enabled) current = await configure(site, current, binding, true, guard);
      if (!current.running)
        await arm(site, '/start', 'POST', undefined, guardSite(site, current, guard));
      await settled(site, true, true, binding);
    }
  }

  async function switchController(guard) {
    const site = sites.at(-1);
    const current = await inspect(site);
    if (current.running || current.enabled) throw new Error('Controller is not stopped');
    if (current.route !== binding) await configure(site, current, binding, false, guard);
  }

  return { verifySites, verifyOperations, verifyDashboard, start, stop, switchController };
}

export async function manageIntentSites({ stage, from, controls, plan, drain, verifyPools }) {
  const { active } = await drain.inspect();
  if (active !== null && active !== from) throw new Error('Unexpected active intent release');
  const guard = async (expected = null) => {
    await verifyPools();
    const evidence = await drain.check(expected);
    await plan.verifyVersion();
    return evidence;
  };
  await plan.verifyVersion();
  await controls.verifySites(stage === 'readiness' ? active !== null : undefined);
  // Never switch the route under an outstanding operation, even when
  // rolling back a partially submitted forward deployment.
  if (stage === 'rollback')
    await controls.verifyOperations(plan.supersede ?? plan.resume ?? [], true);
  else await controls.verifyOperations(plan.resume);
  if (stage !== 'drain') await controls.verifyDashboard(stage !== 'rollback' && active !== null);
  if (stage === 'readiness') {
    const drainEvidence = await guard(active);
    // A long drain scan can outlive an independent host or API transition.
    const running = active !== null;
    await controls.verifySites(running);
    const dashboardRunning = await controls.verifyDashboard(running);
    await plan.verifyVersion();
    return { ready: true, active: running, dashboardRunning, drain: drainEvidence };
  }
  if (stage === 'activate') {
    if (active === from) {
      await controls.verifySites(true);
      await plan.verifyVersion();
      return { active: true };
    }
    await guard();
    try {
      await controls.start(guard);
      await controls.verifyOperations(plan.resume);
      await guard();
      await controls.verifySites(true);
      await controls.verifyDashboard(false);
      await plan.verifyVersion();
    } catch (error) {
      // Admission is still closed. Make a partial start resumable even
      // if Azure is unavailable during compensating shutdown.
      await controls.stop(guard);
      throw error;
    }
    // A lost commit response is ambiguous. Never tear down a host that
    // might already have accepted work. A retry reconciles the latch.
    await drain.setActive(null, from);
    return { active: true };
  }
  if (active !== null) await drain.setActive(active, null);
  // Busy work keeps its original running controller and peers. Admission
  // remains closed between attempts until an explicit activation succeeds.
  await guard();
  await controls.stop(guard);
  if (stage === 'rollback') await controls.switchController(guard);
  return { active: false, drain: await guard() };
}
