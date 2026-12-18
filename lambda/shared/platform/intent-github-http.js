import { githubApiBase, githubFetch } from '../git-providers/github-instance.js';
import { isSafeRef } from '../repo-validation.js';
import { readHttpBytes, readHttpJson } from './http.js';

export class GitHubRequestError extends Error {
  constructor(status) {
    super('GitHub repository request failed');
    this.status = status;
  }
}

export function verifyGitHub(value) {
  if (!value) throw new Error('GitHub repository verification failed');
}

export function githubRepository(binding, { token, fetchImpl }) {
  const root = githubApiBase() + '/repos/' + binding.repo;
  async function request(
    path,
    { body, method = body ? 'POST' : 'GET', missing, list, rendered, limit = 1024 * 1024 } = {},
  ) {
    try {
      const graphql = path === '/graphql';
      const response = await githubFetch(fetchImpl, (graphql ? githubApiBase() : root) + path, {
        method,
        redirect: 'error',
        signal: AbortSignal.timeout(20000),
        headers: {
          Authorization: 'Bearer ' + token,
          Accept: rendered ? 'application/vnd.github.full+json' : 'application/vnd.github+json',
          'Content-Type': 'application/json',
        },
        body: body && JSON.stringify(body),
      });
      if (response.status !== (method === 'POST' && !graphql ? 201 : 200)) {
        await response.body?.cancel();
        if (missing && response.status === 404) return null;
        throw new GitHubRequestError(response.status);
      }
      if (!list) return await readHttpJson(response, limit);
      const items = JSON.parse(await readHttpBytes(response, limit));
      verifyGitHub(Array.isArray(items));
      return { items, more: /rel="next"/.test(response.headers.get('link') ?? '') };
    } catch (error) {
      // No response bodies, tokens or transport details leave this boundary.
      throw new GitHubRequestError(error instanceof GitHubRequestError ? error.status : undefined);
    }
  }
  async function head(branch) {
    verifyGitHub(isSafeRef(branch));
    const ref = await request('/git/ref/heads/' + branch, { missing: true });
    if (!ref) return null;
    verifyGitHub(
      ref.ref === 'refs/heads/' + branch &&
        ref.object?.type === 'commit' &&
        /^[a-f0-9]{40}$/.test(ref.object.sha),
    );
    return ref.object.sha;
  }
  return { request, head };
}
