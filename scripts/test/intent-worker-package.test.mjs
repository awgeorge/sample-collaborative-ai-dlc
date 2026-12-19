import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { execFileSync, fork } from 'node:child_process';
import { createServer, request } from 'node:https';
import { libraryProject } from '../../lambda/shared/platform/test/intent-npm-fixture.js';
import { privateIntentPost } from '../../lambda/agentcore/intent-private-http.js';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { packageIntentWorker, verifyWorkerLibraries } from '../package-intent-worker.mjs';

test('the isolated worker starts from a reproducible standalone context with pinned CLI and document converter', async (t) => {
  const root = await mkdtemp(path.join(await realpath(tmpdir()), 'intent build '));
  t.after(() => rm(root, { force: true, recursive: true }));
  const dir = path.join(root, 'worker');
  const version = await packageIntentWorker(dir);
  assert.match(version, /^[a-f0-9]{64}$/);
  assert.equal(await packageIntentWorker(path.join(root, 'other')), version);
  const read = (file) => readFile(path.join(dir, file), 'utf8');
  const cli = '@github/copilot-linux-x64';
  const lock = JSON.parse(await read('package-lock.json'));
  assert.deepEqual(Object.keys(lock.packages), ['', 'node_modules/' + cli]);
  const reviewed = JSON.parse(
    await readFile(new URL('../../package-lock.json', import.meta.url), 'utf8'),
  ).packages;
  const binary = lock.packages['node_modules/' + cli];
  assert.equal(binary.version, reviewed[''].devDependencies['@github/copilot']);
  assert.equal(binary.integrity, reviewed['node_modules/' + cli].integrity);
  assert.equal(binary.optional, undefined);
  const docker = await read('Dockerfile');
  assert.match(docker, /FROM node:.+@sha256:[0-9a-f]{64}/);
  // Installing tools alone leaves vulnerable packages inherited from the pinned base.
  assert.match(
    docker.replaceAll(/\\\n/g, ' '),
    /^RUN apt-get update\s+&& apt-get upgrade\b.*&& apt-get install\b/m,
  );
  assert.match(docker, /USER node\nEXPOSE 8080/);
  assert.doesNotMatch(docker, /COPY \. |ADD |--mount=type=secret/);
  assert.match(await read('.dockerignore'), /^\*\n/);
  assert.match(docker, /--only-binary=:all: --require-hashes -r intent-documents.txt/);
  assert.match(await read('intent-documents.txt'), /^markitdown==0\.1\.8 /m);
  for (const file of ['intent-documents.txt', 'mcp/intent-document.py']) {
    assert.ok((await read('.dockerignore')).split('\n').includes('!' + file));
    assert.ok(docker.includes(file));
    assert.equal(
      await read(file),
      await readFile(new URL('../../lambda/agentcore/' + file, import.meta.url), 'utf8'),
    );
  }
  const runner = 'checks/intent-check-runner.js';
  assert.match(docker, /COPY checks\/ .\/checks\//);
  assert.equal(
    await read('checks/npm-approval.json'),
    await readFile(
      new URL('../../lambda/shared/platform/intent-npm-approval.json', import.meta.url),
      'utf8',
    ),
  );
  for (const file of [runner, 'checks/npm-approval.json', 'checks/lib.es2022.d.ts'])
    assert.ok((await read('.dockerignore')).split('\n').includes('!' + file));
  const changed = JSON.parse(await read('checks/npm-approval.json'));
  changed.packages.additional = changed.packages.zod;
  await assert.rejects(
    verifyWorkerLibraries(changed, path.join(dir, runner)),
    /Packaged npm import check failed/,
  );
  const child = fork(path.join(dir, runner), [], {
    cwd: dir,
    env: {},
    execArgv: [],
    timeout: 15000,
  });
  t.after(() => child.kill());
  const reports = [];
  child.on('message', (result) => reports.push(result));
  child.send({ profile: 'typescript-npm-v1', sources: Object.entries(libraryProject()) });
  const [code] = await once(child, 'exit');
  assert.equal(code, 0);
  assert.equal(reports.length, 1);
  assert.equal(reports[0].status, 'passed');
  assert.equal(reports[0].tests, 2);
  // The proxy is bundled one level below the worker. Exercise its real
  // runner lookup and verify only the operation goes to the gateway.
  const { createGatewayProxyServer } = await import(
    pathToFileURL(path.join(dir, 'mcp/gateway-proxy.js'))
  );
  const workspace = path.join(root, 'workspace');
  for (const folder of ['src', 'test'])
    await mkdir(path.join(workspace, folder), { recursive: true });
  await writeFile(path.join(workspace, 'src/value.ts'), 'export const value=1;');
  await writeFile(
    path.join(workspace, 'test/value.test.ts'),
    'import {value} from "../src/value.js";export function testValue(){return value===1;}',
  );
  const calls = [];
  const { server: proxy } = createGatewayProxyServer({
    client: {
      callTool: async (input) => {
        calls.push(input);
        return { workspace: 'run_workspace_checks' };
      },
    },
    role: 'author',
    target: 'aidlc',
    scope: { checkpointOwner: true, policy: {} },
    env: {
      AIDLC_INTENT_GATEWAY: 'copilot',
      AIDLC_INTENT_WORKSPACE_MODE: 'checked-edit',
      AIDLC_INTENT_REPOS: '["org/repo"]',
      AIDLC_INTENT_WORKSPACE_DIR: workspace,
    },
  });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  const author = new Client({ name: 'author', version: '1' });
  t.after(() => author.close());
  await proxy.connect(remote);
  await author.connect(local);
  const preview = await author.callTool({ name: 'run_workspace_checks', arguments: {} });
  assert.deepEqual(JSON.parse(preview.content[0].text), { status: 'passed', tests: 1 });
  assert.deepEqual(calls, [{ name: 'aidlc___run_workspace_checks', arguments: {} }]);
  const { loadIntentWorker } = await import(pathToFileURL(path.join(dir, 'index.js')));
  const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const env = {
    INTENT_GATEWAY_ORIGIN: 'https://data.azurewebsites.net',
    INTENT_BROKER_ORIGIN: 'https://tokens.azurewebsites.net',
    INTENT_SESSION_PUBLIC_KEY: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    RUNTIME_MCP_CREDENTIALS: 'gateway_only',
  };
  await assert.rejects(loadIntentWorker(env), { code: 'ENOENT' });
  const folder = path.join(dir, 'node_modules', cli);
  await mkdir(folder, { recursive: true });
  await writeFile(path.join(folder, 'copilot'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  await assert.rejects(loadIntentWorker(env), { code: 'ENOENT' });
  const bin = path.join(dir, '.markitdown', 'bin');
  await mkdir(bin, { recursive: true });
  await writeFile(path.join(bin, 'python'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  for (const change of [
    { INTENT_SESSION_PUBLIC_KEY: env.INTENT_SESSION_PUBLIC_KEY + '!' },
    { INTENT_GATEWAY_ORIGIN: 'http://gateway.azurewebsites.net' },
    { INTENT_GATEWAY_ORIGIN: 'https://gateway.azurewebsites.net/other' },
    { INTENT_BROKER_ORIGIN: env.INTENT_GATEWAY_ORIGIN },
    { INTENT_BROKER_ORIGIN: 'https://user@tokens.azurewebsites.net' },
    { RUNTIME_MCP_CREDENTIALS: 'allow' },
    { NODE_TLS_REJECT_UNAUTHORIZED: '0' },
    { NODE_EXTRA_CA_CERTS: '/tmp/untrusted' },
    { IDENTITY_ENDPOINT: 'injected' },
    { HTTP_PROXY: 'injected' },
    { WORKER_NETWORK_PROFILE: 'anything' },
    { AZURE_CLIENT_ID: 'injected' },
    { COPILOT_PROVIDER_BASE_URL: 'injected' },
    { AWS_ACCESS_KEY_ID: 'injected' },
    { GITHUB_TOKEN: 'injected' },
    { ENGINE_DATA_FUNCTION: 'injected' },
  ])
    await assert.rejects(loadIntentWorker({ ...env, ...change }));
  const server = await loadIntentWorker(env);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const origin = 'http://127.0.0.1:' + server.address().port;
  assert.equal((await fetch(origin + '/health')).status, 204);
  const response = await fetch(origin + '/intent/challenge', { method: 'POST' });
  const { challenge, ...profile } = await response.json();
  assert.match(challenge, /^[a-f0-9]{64}$/);
  assert.deepEqual(profile, {
    runtimeVersion: version,
    engineEndpoint: env.INTENT_GATEWAY_ORIGIN + '/api/intent/engine',
    mcpEndpoint: env.INTENT_GATEWAY_ORIGIN + '/api/intent/mcp',
    copilotEndpoint: env.INTENT_BROKER_ORIGIN + '/api/intent/copilot',
  });
  // Discovery stays local. This exercises the bundled SDK in a child whose
  // module search path cannot see the development dependency tree.
  const client = new Client({ name: 'test', version: '1' });
  t.after(() => client.close());
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [path.join(dir, 'mcp/gateway-proxy.js')],
      cwd: dir,
      env: {
        AIDLC_INTENT_GATEWAY: 'copilot',
        AIDLC_MCP_GATEWAY_URL: profile.mcpEndpoint,
        AIDLC_MCP_GATEWAY_GRANT: 'fixture',
        V2_EXECUTION_ID: 'intent',
        V2_INTENT_ID: 'intent',
        V2_PROJECT_ID: 'project',
        V2_STAGE_ID: 'plan',
        V2_STAGE_INSTANCE_ID: 'plan0',
        V2_MCP_ROLE: 'author',
      },
    }),
  );
  assert.deepEqual((await client.listTools()).tools.map((tool) => tool.name).toSorted(), [
    'ask_question',
    'create_artifact',
    'send_output',
  ]);
  const catalog = 'checks/npm-approval.json';
  await writeFile(path.join(dir, catalog), JSON.stringify(changed));
  await assert.rejects(loadIntentWorker(env), /bundled approval/);
  await writeFile(path.join(dir, catalog), await readFile(path.join(root, 'other', catalog)));
  await rm(path.join(dir, runner));
  await assert.rejects(loadIntentWorker(env), { code: 'ENOENT' });
  await writeFile(path.join(dir, runner), await readFile(path.join(root, 'other', runner)));
  await rm(path.join(dir, 'prompts', 'mcp-execution-annex.md'));
  await assert.rejects(loadIntentWorker(env), { code: 'ENOENT' });
});

test('the bundled proxy passes only verified bytes and a fixed format to the private converter', async (t) => {
  const dir = await mkdtemp(path.join(await realpath(tmpdir()), 'intent converter '));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await packageIntentWorker(dir);
  const bin = path.join(dir, '.markitdown', 'bin');
  await mkdir(bin, { recursive: true });
  // Exercise the actual subprocess boundary without requiring Python in Node CI.
  await writeFile(
    path.join(bin, 'python'),
    '#!' +
      process.execPath +
      '\n' +
      `
    import { readFileSync } from 'node:fs';
    process.stdout.write(JSON.stringify({
      args: process.argv.slice(2),
      cwd: process.cwd(),
      // macOS may populate its own text encoding setting in a child.
      env: Object.keys(process.env).filter((key) => key !== '__CF_USER_TEXT_ENCODING').sort(),
      input: readFileSync(0, 'utf8'),
    }));
  `,
    { mode: 0o700 },
  );
  const { createIntentMcpClient } = await import(
    pathToFileURL(path.join(dir, 'mcp/gateway-proxy.js'))
  );
  const referenceDir = path.join(dir, 'references');
  await mkdir(referenceDir);
  const attachmentId = randomUUID();
  const bytes = Buffer.from('%PDF-1.7 fixture');
  await writeFile(path.join(referenceDir, attachmentId + '-report.pdf'), bytes);
  const document = {
    attachmentId,
    size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    mimeType: 'application/pdf',
  };
  const client = createIntentMcpClient({
    endpoint: 'https://gateway.invalid/mcp',
    headers: { 'x-private': randomUUID() },
    referenceDir,
    fetcher: async () => Response.json({ document }),
  });
  const result = await client.callTool({
    name: 'aidlc___read_attachment',
    arguments: { attachmentId },
  });
  const { untrustedText, nextOffset } = JSON.parse(result.content[0].text);
  assert.equal(nextOffset, null);
  assert.deepEqual(JSON.parse(untrustedText), {
    args: ['-I', '-B', path.join(dir, 'mcp', 'intent-document.py'), 'pdf'],
    cwd: '/',
    env: ['OMP_NUM_THREADS', 'OPENBLAS_NUM_THREADS'],
    input: bytes.toString(),
  });
});

test('hosted worker POSTs require private DNS and retain TLS hostname checks without redirects', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'intent-post-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const host = 'gateway.azurewebsites.net';
  const key = path.join(root, 'key');
  const cert = path.join(root, 'cert');
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=' + host,
      '-addext',
      'subjectAltName=DNS:' + host,
      '-keyout',
      key,
      '-out',
      cert,
    ],
    { stdio: 'ignore' },
  );
  const ca = await readFile(cert);
  const calls = [];
  const server = createServer({ key: await readFile(key), cert: ca }, async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    calls.push([req.method, req.headers.host, req.socket.servername, req.url, body]);
    if (req.url.endsWith('/mcp')) res.writeHead(307, { location: '/api/intent/engine' });
    else res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const url = 'https://' + host + '/api/intent/engine';
  const options = {
    method: 'POST',
    redirect: 'error',
    headers: { 'content-type': 'application/json' },
    body: '{}',
    signal: AbortSignal.timeout(10000),
  };
  const post = (address, destination = url) =>
    privateIntentPost(destination, options, {
      resolve(_host, _options, callback) {
        process.nextTick(callback, null, address);
      },
      // Route only the approved test address to loopback, preserving SNI.
      send(target, settings, reply) {
        return request(
          target,
          {
            ...settings,
            port: server.address().port,
            ca,
            lookup(name, opts, callback) {
              settings.lookup(name, opts, (error, ip, family) => {
                if (error) return callback(error);
                if (ip !== '10.240.0.8') return callback(new Error('unexpected socket address'));
                callback(null, '127.0.0.1', family);
              });
            },
          },
          reply,
        );
      },
    });
  for (const ip of ['192.0.2.1', '127.0.0.1', '169.254.169.254', '172.32.0.1', '::1'])
    await assert.rejects(post(ip), /private intent endpoint/);
  await assert.rejects(post('10.240.0.8', url.replace('gateway.', 'broker.')), {
    code: 'ERR_TLS_CERT_ALTNAME_INVALID',
  });
  assert.deepEqual(calls, []);
  const result = await post('10.240.0.8');
  assert.equal(result.headers.get('content-type'), 'application/json');
  assert.deepEqual(await result.json(), { ok: true });
  await assert.rejects(post('10.240.0.8', url.replace('/engine', '/mcp')), /request failed/);
  assert.deepEqual(
    calls,
    ['engine', 'mcp'].map((route) => [
      'POST',
      host + ':' + server.address().port,
      host,
      '/api/intent/' + route,
      '{}',
    ]),
  );
});
