import { CryptographyClient } from '@azure/keyvault-keys';
import { githubApiBase, githubFetch } from '../../git-providers/github-instance.js';
import { intentGitHubBindings, requireGitHubBinding } from '../intent-github.js';
import { readHttpJson } from '../http.js';
import { keyReference } from './grants.js';

const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
const unavailable = () => new Error('Hosted GitHub access unavailable');

export function intentGitHubConfiguration(env, issueReader = false) {
  const bindings = intentGitHubBindings(env);
  if (!bindings) return;
  if (issueReader && !bindings.some((b) => b.issueReaderInstallationId)) return;
  const keyId = issueReader ? env.INTENT_GITHUB_READER_KEY_ID : env.INTENT_GITHUB_APP_KEY_ID;
  const app = issueReader ? env.INTENT_GITHUB_READER_APP_ID : env.INTENT_GITHUB_APP_ID;
  if (issueReader && app === env.INTENT_GITHUB_APP_ID) throw unavailable();
  const key = keyReference(keyId);
  // Key Vault grants cover every version of a named signing key.
  const conflicts = [env.INTENT_SESSION_SIGNING_KEY_ID, env.QUORUM_SESSION_SIGNING_KEY_ID];
  if (issueReader) conflicts.push(env.INTENT_GITHUB_APP_KEY_ID);
  if (
    !/^[1-9]\d{0,15}$/.test(app ?? '') ||
    keyId !== key.origin + '/keys/' + key.name + '/' + key.version ||
    conflicts.some((id) => {
      if (!id) return false;
      const other = keyReference(id);
      return key.origin === other.origin && key.name.toLowerCase() === other.name.toLowerCase();
    })
  )
    throw unavailable();
  return { bindings, keyId, app };
}

// GitHub App signing is separate from both session grants and Copilot OAuth.
// Never give the worker a reusable key, an installation token or a signed URL.
export function createIntentGitHubAccess({
  env,
  credential,
  signer,
  issueReader = false,
  fetcher = fetch,
  clock = Date.now,
}) {
  const config = intentGitHubConfiguration(env, issueReader);
  if (!config) return;
  const { bindings, keyId, app } = config;
  const client =
    signer ?? new CryptographyClient(keyId, credential, { retryOptions: { maxRetries: 0 } });
  return async (projectId, binding, contents, pullRequests) => {
    const issueGrant = contents === 'issues:read' || contents === 'issues:write';
    requireGitHubBinding(bindings, projectId, binding, issueGrant);
    if (issueGrant) {
      if (pullRequests !== undefined || contents !== (issueReader ? 'issues:read' : 'issues:write'))
        throw unavailable();
    } else if (
      issueReader ||
      !['read', 'write'].includes(contents) ||
      (pullRequests !== undefined && !['read', 'write'].includes(pullRequests)) ||
      (contents === 'write' && pullRequests === 'write')
    )
      throw unavailable();
    const requested = issueGrant
      ? { issues: issueReader ? 'read' : 'write' }
      : { contents, ...(pullRequests && { pull_requests: pullRequests }) };
    const installation = issueReader ? binding.issueReaderInstallationId : binding.installationId;
    try {
      const now = Math.floor(clock() / 1000);
      const input =
        encode({ alg: 'RS256', typ: 'JWT' }) +
        '.' +
        encode({ iat: now - 60, exp: now + 480, iss: app });
      const { signature } = await client.signData('RS256', Buffer.from(input));
      const jwt = input + '.' + Buffer.from(signature).toString('base64url');
      const response = await githubFetch(
        fetcher,
        githubApiBase() + '/app/installations/' + installation + '/access_tokens',
        {
          method: 'POST',
          redirect: 'error',
          signal: AbortSignal.timeout(15000),
          headers: {
            Authorization: 'Bearer ' + jwt,
            Accept: 'application/vnd.github+json',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            repository_ids: [binding.repositoryId],
            permissions: requested,
          }),
        },
      );
      if (response.status !== 201) {
        await response.body?.cancel();
        throw unavailable();
      }
      const {
        token,
        permissions,
        repositories,
        expires_at: expires,
      } = await readHttpJson(response, 128 * 1024);
      if (
        typeof token !== 'string' ||
        !token ||
        !(Date.parse(expires) > clock()) ||
        Object.entries(requested).some(([name, level]) => permissions?.[name] !== level) ||
        Object.entries(permissions).some(
          ([name, level]) =>
            !Object.hasOwn(requested, name) && !(name === 'metadata' && level === 'read'),
        ) ||
        !Array.isArray(repositories) ||
        repositories?.length !== 1 ||
        repositories[0].id !== binding.repositoryId ||
        repositories[0].full_name !== binding.repo
      )
        throw unavailable();
      return { token, fetchImpl: fetcher };
    } catch {
      throw unavailable();
    }
  };
}
