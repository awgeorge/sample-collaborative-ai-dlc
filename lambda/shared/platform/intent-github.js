import { supportedCheckProfile } from './intent-checks.js';
import { isDeepStrictEqual } from 'node:util';
import { isValidRepoPath, isSafeRef } from '../repo-validation.js';
import { PlatformError, requireFields, requireIdentifier } from './contracts.js';

const invalid = () =>
  new PlatformError('INVALID_INTENT_PROFILE', 'Invalid hosted GitHub binding', 503);

// A pinned tree that cannot be checkpointed will never improve on retry.
export class UnsupportedGitHubSnapshot extends Error {}

// Configuration is shared by admission and the private controller. A space
// editor cannot grant the project access to another installation or repo.
export function intentGitHubBindings(env) {
  if (env.INTENT_GITHUB_REPOSITORIES === undefined) return;
  try {
    const entries = JSON.parse(env.INTENT_GITHUB_REPOSITORIES);
    if (!Array.isArray(entries) || !entries.length) throw invalid();
    const seen = new Set();
    return entries.map((entry) => {
      requireFields(entry, [
        'projectId',
        'repo',
        'repositoryId',
        'installationId',
        'baseBranch',
        'issueReaderInstallationId',
        'checks',
      ]);
      const { projectId, repo, repositoryId, installationId, baseBranch } = entry;
      requireIdentifier(projectId, 'projectId');
      if (
        (entry.checks !== undefined && !supportedCheckProfile(entry.checks)) ||
        !isValidRepoPath(repo) ||
        !/^[a-zA-Z0-9-]+\/[\w.-]+$/.test(repo) ||
        ![repositoryId, installationId].every((id) => Number.isSafeInteger(id) && id > 0) ||
        (entry.issueReaderInstallationId !== undefined &&
          (!Number.isSafeInteger(entry.issueReaderInstallationId) ||
            entry.issueReaderInstallationId < 1 ||
            entry.issueReaderInstallationId === installationId)) ||
        !isSafeRef(baseBranch) ||
        baseBranch.startsWith('aidlc/') ||
        baseBranch
          .split('/')
          .some((s) => !s || s.startsWith('.') || s.endsWith('.lock') || s.endsWith('.'))
      )
        throw invalid();
      for (const key of [repo.toLowerCase(), repositoryId]) {
        const id = JSON.stringify([projectId, key]);
        if (seen.has(id)) throw invalid();
        seen.add(id);
      }
      return Object.freeze(entry);
    });
  } catch {
    throw invalid();
  }
}

export function bindIntentGitHub(meta, bindings) {
  const repos = meta.repos ?? [];
  if (!repos.length) return;
  const selected = repos.map((repo) =>
    bindings?.find((b) => b.projectId === meta.projectId && b.repo === repo),
  );
  if (
    new Set(repos).size !== repos.length ||
    meta.sparseCheckout ||
    meta.prStrategy === 'pr-per-unit' ||
    selected.some(
      (b) => !b || (meta.repoProviders?.[b.repo] ?? meta.gitProvider ?? 'github') !== 'github',
    )
  )
    throw new PlatformError(
      'UNSUPPORTED_INTENT_PLAN',
      'Each repository needs an approved GitHub binding for this project',
      409,
    );
  return selected.map(gitBinding);
}

// Adding an issue reader must not retarget or invalidate existing Git pins.
function gitBinding({ issueReaderInstallationId: _reader, ...git }) {
  return git;
}

export function requireGitHubBinding(bindings, projectId, binding, issues = false) {
  if (
    binding.projectId !== projectId ||
    (issues && !binding.issueReaderInstallationId) ||
    !bindings.some((b) => {
      // A later opt-in must not retarget a pre-checks run. New checked runs
      // fail closed if the configured toolchain is removed or replaced.
      const { checks: _profile, ...legacy } = b;
      const selected = binding.checks ? b : legacy;
      return isDeepStrictEqual(issues ? selected : gitBinding(selected), binding);
    })
  )
    throw invalid();
}

export function intentGitBranch(scope) {
  const branch = 'aidlc/' + scope.intentId + '-' + scope.orchestratorRunId;
  if (!isSafeRef(branch) || branch.split('/').length !== 2) throw invalid();
  return branch;
}
