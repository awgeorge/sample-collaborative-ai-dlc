import assert from 'node:assert/strict';
import test from 'node:test';
import { deployAzureFunctions } from '../deploy-azure-functions.mjs';
import {
  fixture,
  operation,
  subscription,
  targets,
} from './helpers/azure-functions-deployment.mjs';

test('preflights all sites, publishes verified bytes in order and waits for each exact operation', async (t) => {
  const { options, sent, messages } = await fixture(t);
  await deployAzureFunctions(options);
  assert.deepEqual(sent, targets);
  assert.deepEqual(
    messages.filter((line) => line.startsWith('Verified')),
    targets.map((name) => 'Verified ' + name),
  );
  assert.doesNotMatch(messages.join(' '), /fixture/);
});

test('rejects an unapproved final ZIP, swapped site IDs and missing federation before requests', async (t) => {
  const { options, calls } = await fixture(t);
  const { binding, digests } = options;
  await assert.rejects(
    deployAzureFunctions({
      ...options,
      digests: { ...digests, 'azure-api': digests['azure-quorum'] },
    }),
    /Unapproved/,
  );
  await assert.rejects(
    deployAzureFunctions({ ...options, credential: undefined }),
    /workload identity/,
  );
  binding.sites['azure-api'] = binding.sites['azure-broker'];
  await assert.rejects(deployAzureFunctions(options), /Unexpected deployment site/);
  assert.equal(calls.length, 0);
});

test('fails before any upload if the controller is live, public, redirected or bound to another identity', async (t) => {
  for (const mutation of [
    (app) => {
      app.properties.state = 'Running';
    },
    (app) => {
      app.properties.publicNetworkAccess = 'Enabled';
    },
    (app) => {
      app.properties.defaultHostName = 'outside.example.org';
    },
    (app) => {
      app.properties.enabledHostNames = ['another.scm.azurewebsites.net'];
    },
    (app) => {
      app.identity.userAssignedIdentities = {};
    },
    (app) => {
      app.properties.functionAppConfig.deployment.storage.authentication.type =
        'StorageAccountConnectionString';
    },
  ]) {
    const { options, sent } = await fixture(t, {
      changeSite(app) {
        if (app.id.endsWith('-api')) mutation(app);
      },
    });
    await assert.rejects(deployAzureFunctions(options), /stopped private Flex/);
    assert.deepEqual(sent, []);
  }
});

test('stops after the first submission on an ambiguous response, mismatched receipt, failure or activation', async (t) => {
  for (const scenario of [
    { upload: () => new Response('fixture', { status: 403 }) },
    { upload: () => new Response('https://outside.example.org', { status: 202 }) },
    {
      status: () =>
        Response.json({ properties: { deploymentId: subscription, status: 'RuntimeSuccessful' } }),
    },
    {
      status: () =>
        Response.json({ properties: { deploymentId: operation, status: 'RuntimeFailed' } }),
    },
    { status: () => new Response('fixture', { status: 404 }) },
    {
      changeSite(app, sent) {
        if (sent.length) app.properties.state = 'Running';
      },
    },
  ]) {
    const { options, sent, messages } = await fixture(t, scenario);
    await assert.rejects(
      deployAzureFunctions(options),
      /OneDeploy|deployment ID|review|Unable to verify|stopped private Flex/,
    );
    assert.deepEqual(sent, ['azure-quorum']);
    assert.doesNotMatch(messages.join(' '), /Verified|fixture|outside/);
  }
});

test('resumes only after polling the recorded sites and retries a confirmed failure once', async (t) => {
  const polled = [];
  const { options, sent } = await fixture(t, {
    status(target, uploads) {
      polled.push(target);
      const failed = target === 'azure-broker' && uploads.length === 2;
      return Response.json({
        properties: {
          deploymentId: operation,
          status: failed ? 'BuildFailed' : 'RuntimeSuccessful',
        },
      });
    },
  });
  const writes = [];
  options.checkpoint = async (entries) => writes.push(entries);
  await assert.rejects(deployAzureFunctions(options), /review/);
  const [quorum, broker] = targets.map((target) => ({ target, operation }));
  assert.deepEqual(writes, [
    [{ ...quorum, operation: null }],
    [quorum],
    [quorum, { ...broker, operation: null }],
    [quorum, broker],
  ]);
  const recovered = await deployAzureFunctions({ ...options, resume: writes.at(-1) });
  assert.deepEqual(polled, [...targets.slice(0, 2), ...targets.slice(0, 2), ...targets.slice(1)]);
  assert.deepEqual(sent, ['azure-quorum', 'azure-broker', 'azure-broker', 'azure-api']);
  assert.deepEqual(
    recovered,
    targets.map((target) => ({ target, operation })),
  );
});

test('a failed checkpoint, unknown POST outcome or malformed prefix cannot authorize another upload', async (t) => {
  const { options, sent } = await fixture(t, {
    upload() {
      throw new Error('connection lost');
    },
  });
  await assert.rejects(
    deployAzureFunctions({
      ...options,
      checkpoint: async () => {
        throw new Error('conflict');
      },
    }),
    /conflict/,
  );
  assert.deepEqual(sent, []);
  let recorded;
  await assert.rejects(
    deployAzureFunctions({
      ...options,
      checkpoint: async (entries) => {
        recorded = entries;
      },
    }),
    /connection lost/,
  );
  for (const key of ['resume', 'supersede']) {
    await assert.rejects(deployAzureFunctions({ ...options, [key]: recorded }), /Unresolved/);
    for (const invalid of [
      [{ target: 'azure-api', operation }],
      [{ target: 'azure-quorum', operation: '../latest' }],
      [...recorded, { target: 'azure-broker', operation }],
    ])
      await assert.rejects(deployAzureFunctions({ ...options, [key]: invalid }), /checkpoints/);
  }
  assert.deepEqual(sent, ['azure-quorum']);
});

test('neither resume nor replacement can overtake an ambiguous operation', async (t) => {
  for (const status of ['TimedOut', 'PostBuildRestartRequired', 'Unknown']) {
    const { options, sent } = await fixture(t, {
      status: () => Response.json({ properties: { deploymentId: operation, status } }),
    });
    for (const key of ['resume', 'supersede'])
      await assert.rejects(
        deployAzureFunctions({
          ...options,
          [key]: [{ target: 'azure-quorum', operation }],
        }),
        /review/,
      );
    assert.deepEqual(sent, []);
  }
});
