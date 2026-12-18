import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { bindIntentGitHub, intentGitHubBindings, requireGitHubBinding } from '../intent-github.js';
import { checkProject } from '../intent-github-objects.js';
import { createGitProgress, requireDeliveryCheck } from '../postgres/intent-github.js';
import { createIntentGitHubAccess } from '../azure/intent-github.js';

const projectId = randomUUID();
const repo = 'team/service';
const binding = {
  projectId,
  repo,
  repositoryId: 123,
  installationId: 456,
  baseBranch: 'stable/base',
};
const env = {
  INTENT_GITHUB_REPOSITORIES: JSON.stringify([binding]),
  INTENT_GITHUB_APP_ID: '189',
  INTENT_GITHUB_APP_KEY_ID:
    'https://example.vault.azure.net/keys/github/' + randomUUID().replaceAll('-', ''),
};
const meta = { projectId, repos: [repo], gitProvider: 'github' };

it('binds only exact project and GitHub.com repository identities', () => {
  const bindings = intentGitHubBindings(env);
  expect(bindIntentGitHub(meta, bindings)).toEqual([binding]);
  expect(intentGitHubBindings({})).toBeUndefined();
  for (const patch of [
    { projectId: randomUUID() },
    { repos: [repo, repo] },
    { repos: [repo, 'team/other'] },
    { repoProviders: { [repo]: 'gitlab' } },
    { prStrategy: 'pr-per-unit' },
    { sparseCheckout: true },
  ])
    expect(() => bindIntentGitHub({ ...meta, ...patch }, bindings)).toThrow(/approved/);
  for (const patch of [
    { repo: '../escape' },
    { repo: 'github:server/team/sample' },
    { baseBranch: 'aidlc/intent' },
    { baseBranch: '../base' },
    { installationId: 0 },
    { repositoryId: null },
    { extra: true },
    { checks: 'npm test' },
    { checks: { command: 'tsc' } },
  ])
    expect(() =>
      intentGitHubBindings({
        INTENT_GITHUB_REPOSITORIES: JSON.stringify([{ ...binding, ...patch }]),
      }),
    ).toThrow(/binding/);
  expect(() =>
    intentGitHubBindings({ INTENT_GITHUB_REPOSITORIES: JSON.stringify([binding, binding]) }),
  ).toThrow();
});

function app(patch = {}) {
  const signer = { signData: vi.fn(async () => ({ signature: Buffer.alloc(256) })) };
  const value = randomUUID();
  const fetcher = vi.fn(async () =>
    Response.json(
      {
        token: value,
        expires_at: new Date(Date.now() + 60000).toISOString(),
        permissions: { contents: 'write' },
        repositories: [{ id: 123, full_name: repo }],
        ...patch,
      },
      { status: 201 },
    ),
  );
  return { signer, fetcher, value, access: createIntentGitHubAccess({ env, signer, fetcher }) };
}

it('mints only repository-scoped installation tokens using a separate signing key', async () => {
  const { signer, fetcher, access, value } = app();
  expect(createIntentGitHubAccess({ env: {} })).toBeUndefined();
  expect(() =>
    createIntentGitHubAccess({
      env: { ...env, INTENT_SESSION_SIGNING_KEY_ID: env.INTENT_GITHUB_APP_KEY_ID },
      signer,
    }),
  ).toThrow();
  await expect(access(randomUUID(), binding, 'write')).rejects.toThrow();
  await expect(access(projectId, { ...binding, repositoryId: 44 }, 'read')).rejects.toThrow();
  expect(signer.signData).not.toHaveBeenCalled();
  expect((await access(projectId, binding, 'write')).token).toBe(value);
  expect(signer.signData).toHaveBeenCalledWith('RS256', expect.any(Buffer));
  const [url, request] = fetcher.mock.calls[0];
  expect(url).toBe('https://api.github.com/app/installations/456/access_tokens');
  expect(request.redirect).toBe('error');
  expect(JSON.parse(request.body)).toEqual({
    repository_ids: [123],
    permissions: { contents: 'write' },
  });
  expect(request.body).not.toContain(value);
});

it('denies expired, broadened or misdirected installation responses and sanitizes failures', async () => {
  for (const patch of [
    { expires_at: 'expired' },
    { permissions: { contents: 'read' } },
    { permissions: { contents: 'write', workflows: 'write' } },
    { permissions: { contents: 'write', metadata: 'write' } },
    { repositories: [] },
    { repositories: [{ id: 123, full_name: 'other/repo' }] },
    {
      repositories: [
        { id: 123, full_name: repo },
        { id: 456, full_name: repo },
      ],
    },
  ])
    await expect(app(patch).access(projectId, binding, 'write')).rejects.toThrow(
      'Hosted GitHub access unavailable',
    );
  const { access, fetcher, value } = app();
  fetcher.mockRejectedValueOnce(new Error(value));
  await expect(access(projectId, binding, 'read')).rejects.toThrow(
    'Hosted GitHub access unavailable',
  );
});

it('separates PR publication, polling and branch cleanup permissions', async () => {
  for (const [contents, pull_requests] of [
    ['read', 'write'],
    ['read', 'read'],
    ['write', 'read'],
  ]) {
    const permissions = { contents, pull_requests };
    const { access, fetcher } = app({ permissions: { ...permissions, metadata: 'read' } });
    await access(projectId, binding, contents, pull_requests);
    expect(JSON.parse(fetcher.mock.calls[0][1].body).permissions).toEqual(permissions);
    await expect(access(projectId, binding, contents)).rejects.toThrow();
  }
  const { access, signer } = app();
  await expect(access(projectId, binding, 'write', 'write')).rejects.toThrow();
  expect(signer.signData).not.toHaveBeenCalled();
  await expect(access(projectId, binding, 'write', 'read')).rejects.toThrow();
});

it('separates read-only issue imports from controller issue writes and preserves existing Git grants', async () => {
  const issueBinding = { ...binding, issueReaderInstallationId: 789 };
  const settings = {
    ...env,
    INTENT_GITHUB_REPOSITORIES: JSON.stringify([issueBinding]),
    INTENT_GITHUB_READER_APP_ID: '222',
    INTENT_GITHUB_READER_KEY_ID: env.INTENT_GITHUB_APP_KEY_ID.replace('/github/', '/reader/'),
  };
  expect(bindIntentGitHub(meta, intentGitHubBindings(settings))).toEqual([binding]);
  const rotated =
    settings.INTENT_GITHUB_APP_KEY_ID.split('/').slice(0, -1).join('/') + '/' + 'f'.repeat(32);
  expect(() =>
    createIntentGitHubAccess({
      env: { ...settings, INTENT_GITHUB_READER_KEY_ID: rotated.replace('/github/', '/GitHub/') },
      issueReader: true,
    }),
  ).toThrow('Hosted GitHub access unavailable');
  for (const issueReader of [true, false]) {
    const grant = issueReader ? 'read' : 'write';
    const { signer, fetcher, value } = app({ permissions: { issues: grant, metadata: 'read' } });
    const access = createIntentGitHubAccess({ env: settings, signer, fetcher, issueReader });
    await expect(access(projectId, binding, 'issues:' + grant)).rejects.toThrow();
    await expect(
      access(projectId, issueBinding, issueReader ? 'issues:write' : 'issues:read'),
    ).rejects.toThrow();
    if (issueReader) await expect(access(projectId, binding, 'read')).rejects.toThrow();
    expect(signer.signData).not.toHaveBeenCalled();
    expect((await access(projectId, issueBinding, 'issues:' + grant)).token).toBe(value);
    const [url, opts] = fetcher.mock.calls[0];
    expect(url).toContain('/installations/' + (issueReader ? 789 : 456) + '/');
    expect(JSON.parse(opts.body)).toEqual({
      repository_ids: [123],
      permissions: { issues: grant },
    });
    const wider = app({ permissions: { issues: grant, contents: 'read' } });
    await expect(
      createIntentGitHubAccess({ env: settings, issueReader, signer, fetcher: wider.fetcher })(
        projectId,
        issueBinding,
        'issues:' + grant,
      ),
    ).rejects.toThrow();
  }
  expect(() =>
    createIntentGitHubAccess({
      env: { ...settings, INTENT_GITHUB_READER_APP_ID: settings.INTENT_GITHUB_APP_ID },
      issueReader: true,
    }),
  ).toThrow();
});

const checked = { ...binding, checks: 'typescript-v1' };
it('keeps earlier GitHub runs pinned and denies removed check profiles', () => {
  expect(() => requireGitHubBinding([checked], projectId, binding)).not.toThrow();
  expect(() => requireGitHubBinding([binding], projectId, checked)).toThrow();
  const npm = { ...checked, checks: 'typescript-npm-v1' };
  expect(() => requireGitHubBinding([npm], projectId, checked)).toThrow();
  expect(() => requireGitHubBinding([checked], projectId, npm)).toThrow();
});

it('rejects unsupported toolchains and removal of pinned tests even with replacement tests', () => {
  const file = (name, source) => [
    'workspace/' + name,
    'file',
    Buffer.from(source).toString('base64'),
  ];
  const src = file('src/example.ts', 'export const value=1;');
  const test = file('test/run.test.ts', 'export function testExample(){return true;}');
  const seed = { entries: [src, test] };
  expect(() =>
    checkProject(checked, false, { entries: [...seed.entries, file('package.json', '{}')] }),
  ).toThrow();
  expect(() =>
    checkProject(checked, false, { entries: [src, file('test/other.test.ts', '')] }, seed),
  ).toThrow();
});

it('requires separate matching unit and integrated checks on ref retries and PR delivery', async () => {
  const receipts = new Map();
  const progress = createGitProgress({
    read: async (_, sk) => receipts.get(sk),
    sections: { failed: () => ({ state: 'FAILED' }) },
  });
  const lane = { dispatchId: 'a'.repeat(64), sha256: 'b'.repeat(64) };
  const checkpoint = { dispatchId: 'c'.repeat(64), sha256: 'd'.repeat(64) };
  const pending = { checkpoint, prepared: [], published: 0 };
  const run = {
    scope: { intentId: randomUUID(), orchestratorRunId: randomUUID(), projectId },
    workerProfile: 'pinned',
    plan: { github: [checked] },
    github: { pins: [binding], seed: {}, pending },
    checkpoint,
    section: { lanes: [], merging: { lane, base: { github: [{ tree: '0'.repeat(40) }] } } },
  };
  const inspect = () =>
    progress.inspect({ run, meta: {}, db: { query: async () => ({ rows: [] }) } });
  async function record(target, tree) {
    const { git } = await inspect();
    expect(git).toMatchObject({ kind: 'check', target });
    const report = {
      checkId: git.checkId,
      runtimeVersion: 'v1',
      tree,
      diff: { added: 0, modified: 1, deleted: 0 },
      result: { status: 'passed', tests: 1, buildSha256: 'f'.repeat(64) },
    };
    receipts.set('INTENT_CHECK#' + git.checkId, { report });
    return report;
  }
  const unit = await record('unit', '1'.repeat(40));
  const joined = await record('integrated', '2'.repeat(40));
  const candidate = { tree: joined.tree, unit: { tree: unit.tree } };
  pending.prepared.push(candidate);
  expect((await inspect()).git.kind).toBe('publish');
  candidate.unit = {};
  expect((await inspect()).state).toBe('FAILED');
  candidate.unit = { tree: unit.tree };
  pending.published = 1;
  expect((await inspect()).git.kind).toBe('verify');
  candidate.tree = unit.tree;
  expect((await inspect()).state).toBe('FAILED');
  run.github.checks = [unit, joined];
  expect(() => requireDeliveryCheck(run, checked, { tree: joined.tree })).not.toThrow();
  expect(() => requireDeliveryCheck(run, checked, candidate)).toThrow();
  expect(() => requireDeliveryCheck(run, checked, {})).toThrow();
  run.scope.orchestratorRunId = randomUUID();
  expect(() => requireDeliveryCheck(run, checked, { tree: joined.tree })).toThrow();
});
