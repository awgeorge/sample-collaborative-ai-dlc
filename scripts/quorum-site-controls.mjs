import { hash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { readHttpJson } from '../lambda/shared/platform/http.js';
import { azureQuorumConfiguration } from '../lambda/azure-api/config.js';
import { quorumModelConfiguration } from '../lambda/shared/platform/azure/quorum-configuration.js';
import { uuid } from './azure-release-identity.mjs';
import { siteManagement } from './azure-site-controls.mjs';
import {
  deploymentSites,
  scmHost,
  validateOperations,
  verifyDrainRoute,
} from './deploy-azure-functions.mjs';

export function activationPins(binding, verifier, pins) {
  const sites = deploymentSites(binding);
  const identities = [pins.drain_client_id, pins.publisher_id, binding.client_id];
  if (
    pins.drain_client_id !== verifier.client_id ||
    pins.route_sha256 !== binding.pool_settings.route_sha256 ||
    !identities.every((id) => uuid.test(id)) ||
    new Set(identities.map((id) => id.toLowerCase())).size !== identities.length ||
    Object.keys(pins.sites).length !== sites.length
  )
    throw new Error('Unexpected Quorum activation binding');
  for (const { target } of sites) {
    const pin = pins.sites[target];
    const prefix = binding.prefix + '-' + target.slice('azure-'.length);
    if (
      !new RegExp('^' + prefix + '(-[a-z0-9]+)?([.][a-z0-9-]+)?[.]azurewebsites[.]net$').test(
        pin.hostname,
      ) ||
      !/^[a-f0-9]{64}$/.test(pin.settings_sha256)
    )
      throw new Error('Invalid Quorum site pin');
  }
  return pins;
}

// Match Terraform jsonencode on a flat map of app settings. Keep all raw
// settings in memory and out of the release binding, journal and logs.
export function settingsDigest(settings) {
  const sorted = Object.fromEntries(
    Object.keys(settings)
      .toSorted()
      .map((key) => [key, settings[key]]),
  );
  const bytes = JSON.stringify(sorted).replace(
    /[<>&\u2028\u2029]/g,
    (character) => '\\u' + character.charCodeAt(0).toString(16).padStart(4, '0'),
  );
  return hash('sha256', bytes);
}

const broker = (site) => site.target === 'azure-broker';
function registrations(target, settings) {
  if (target === 'azure-quorum') return ['quorum-model'];
  if (target === 'azure-broker') return ['copilot-consent'];
  return [
    'platform-api',
    'quorum-edit-v1',
    'quorum-check-v1',
    'quorum-work-v1',
    'quorum-signals',
    'quorum-deadlines',
    'discussion-file-cleanup',
    ...(settings.AZURE_WEB_PUBSUB_ENDPOINT ? ['application-events'] : []),
  ];
}

export function quorumSiteControls({
  binding,
  verifier,
  pins,
  approvedHash,
  request,
  wait = sleep,
}) {
  const sites = deploymentSites(binding);
  const { arm, registered, verifyOperations } = siteManagement(request, sites);

  async function inspect(site, polling = false) {
    const resource = await arm(site);
    const state = resource.properties?.state;
    if (polling && ['Starting', 'Stopping'].includes(state)) return;
    if (!['Running', 'Stopped'].includes(state)) throw new Error('Unsettled Quorum site');
    scmHost(site, resource, state);
    const running = state === 'Running';
    const { target } = site;
    const pin = pins.sites[target];
    const settings = (await arm(site, '/config/appsettings/list', 'POST')).properties;
    const [identity] = Object.values(resource.identity.userAssignedIdentities);
    if (
      resource.properties.defaultHostName !== pin.hostname ||
      !settings ||
      Object.values(settings).some((value) => typeof value !== 'string') ||
      (identity.clientId &&
        identity.clientId.toLowerCase() !== settings.AzureWebJobsStorage__clientId.toLowerCase()) ||
      settings.ENTRA_TENANT_ID !== binding.tenant_id ||
      settings.AzureWebJobsStorage__credential !== 'managedidentity' ||
      !uuid.test(settings.AzureWebJobsStorage__clientId) ||
      [pins.drain_client_id, pins.publisher_id, binding.client_id].some(
        (id) => id.toLowerCase() === settings.AzureWebJobsStorage__clientId.toLowerCase(),
      )
    )
      throw new Error('Unexpected Quorum host identity');
    const enabled = settings.AZURE_QUORUM_ENABLED === 'true';
    const base = { ...settings };
    if (!broker(site)) {
      if (
        (!enabled && (running || settings.AZURE_QUORUM_ENABLED !== 'false')) ||
        settings.QUORUM_RELEASE_SHA256 !==
          (enabled && target === 'azure-api' ? approvedHash : undefined)
      )
        throw new Error('Inconsistent Quorum dispatch settings');
      base.AZURE_QUORUM_ENABLED = 'false';
      delete base.QUORUM_RELEASE_SHA256;
      verifyDrainRoute(target, base, verifier, [binding.pool_origin]);
    }
    if (settingsDigest(base) !== pin.settings_sha256)
      throw new Error('Quorum site settings changed');
    return { running, enabled, base };
  }

  async function inventory(active) {
    const hosts = {};
    for (const site of sites) {
      const { running, enabled, base } = await inspect(site);
      if (active !== undefined && (running !== active || enabled !== (active && !broker(site))))
        throw new Error('Unexpected Quorum site state');
      if (active && !(await registered(site, registrations(site.target, base))))
        throw new Error('Unexpected Quorum function registration');
      hosts[site.target] = base;
    }
    const api = hosts['azure-api'];
    const model = hosts['azure-quorum'];
    const consent = hosts['azure-broker'];
    const controller = azureQuorumConfiguration({ ...api, AZURE_QUORUM_ENABLED: 'true' });
    const worker = quorumModelConfiguration(
      {
        ...model,
        AZURE_QUORUM_ENABLED: 'true',
        QUORUM_MODEL_ORIGIN: 'https://' + pins.sites['azure-quorum'].hostname,
      },
      { name: model.QUORUM_HUB_NAME, account: model.QUORUM_STORAGE_ACCOUNT },
    );
    if (
      !controller.session ||
      controller.profile.route !== worker.profile.route ||
      api.AZURE_CONTROL_CLIENT_ID !== api.AzureWebJobsStorage__clientId ||
      model.AZURE_QUORUM_CLIENT_ID !== model.AzureWebJobsStorage__clientId ||
      model.AZURE_BROKER_CLIENT_ID !== consent.AzureWebJobsStorage__clientId ||
      consent.AZURE_BROKER_CLIENT_ID !== consent.AzureWebJobsStorage__clientId ||
      model.AZURE_COPILOT_TOKEN_VAULT_URL !== consent.AZURE_COPILOT_TOKEN_VAULT_URL ||
      api.COPILOT_OAUTH_CLIENT_ID !== consent.COPILOT_OAUTH_CLIENT_ID ||
      api.APPLICATION_ORIGIN !== consent.APPLICATION_ORIGIN
    )
      throw new Error('Inconsistent Quorum peer routes');
  }

  // The admission lock excludes authenticated starts. Exercise each private
  // HTTP handler without an assertion, user token, grant, prompt or cookie.
  async function probeHosts() {
    for (const [target, path] of [
      ['azure-quorum', '/api/quorum/invoke'],
      ['azure-broker', '/api/agent-auth/copilot/status'],
      ['azure-api', '/api/platform/readiness'],
    ]) {
      const model = target === 'azure-quorum';
      const response = await request.fetcher('https://' + pins.sites[target].hostname + path, {
        method: model ? 'POST' : 'GET',
        credentials: 'omit',
        redirect: 'error',
        cache: 'no-store',
        signal: AbortSignal.timeout(30000),
      });
      if (
        response.status !== (model ? 403 : 401) ||
        !response.headers
          .get('cache-control')
          ?.split(/\s*,\s*/)
          .includes('no-store') ||
        (!model &&
          (response.headers.get('www-authenticate') !== 'Bearer' ||
            (await readHttpJson(response, 65536)).code !== 'UNAUTHENTICATED'))
      )
        throw new Error('Missing private authentication challenge for ' + target);
    }
  }

  async function settle(site, running, enabled) {
    for (let attempt = 0; attempt < 30; attempt++) {
      const current = await inspect(site, true);
      if (
        current?.running === running &&
        current.enabled === enabled &&
        (!running || (await registered(site, registrations(site.target, current.base))))
      )
        return current;
      await wait(2000);
    }
    throw new Error('Quorum site did not settle');
  }

  async function transition(active, guard) {
    // The API dispatches only after both peers are registered. On shutdown
    // stop the dispatcher first. The broker has no Quorum enable flag.
    for (const site of active ? sites : sites.toReversed()) {
      let before = await inspect(site);
      async function fenced() {
        await guard();
        const now = await inspect(site);
        if (now.running !== before.running || now.enabled !== before.enabled)
          throw new Error('Quorum site changed during verification');
      }
      if (!active && before.running) {
        await arm(site, '/stop', 'POST', undefined, fenced);
        before = await settle(site, false, before.enabled);
      }
      if (!broker(site) && before.enabled !== active) {
        if (before.running) throw new Error('Cannot reconfigure a running Quorum site');
        await arm(
          site,
          '/config/appsettings',
          'PUT',
          {
            ...before.base,
            AZURE_QUORUM_ENABLED: String(active),
            ...(active && site.target === 'azure-api' && { QUORUM_RELEASE_SHA256: approvedHash }),
          },
          fenced,
        );
        before = await settle(site, false, active);
      }
      if (active) {
        if (!before.running) await arm(site, '/start', 'POST', undefined, fenced);
        await settle(site, true, !broker(site));
      }
    }
  }
  return {
    inventory,
    probeHosts,
    transition,
    verifyOperations: (operations) => {
      validateOperations(operations, true);
      return verifyOperations(operations);
    },
  };
}
