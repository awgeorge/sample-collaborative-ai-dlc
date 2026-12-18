import { syncGitHubIssue } from './intent-github-sync.js';
import { deliveryMarkers, selectDeliveryPr, withDeliveryMarker } from '../delivery-marker.js';
import { mergedUnitPrDelivered } from '../unit-pr-delivery.js';
import { githubRepository, verifyGitHub as check } from './intent-github-http.js';

const oid = (sha) => typeof sha === 'string' && /^[a-f0-9]{40}$/.test(sha);
const matches = (binding, repo) =>
  repo?.id === binding.repositoryId && repo.full_name === binding.repo;
const uncertain = (reason) => ({ status: 'uncertain', reason });
const source = (binding, branch) => binding.repo.split('/')[0] + ':' + branch;

async function discover(request, binding, row) {
  const pulls = [];
  for (let page = 1; ; page++) {
    check(page <= 10);
    const search = new URLSearchParams({
      state: 'all',
      head: source(binding, row.branch),
      per_page: '50',
      page: String(page),
    });
    const { items, more } = await request('/pulls?' + search, {
      list: true,
      limit: 8 * 1024 * 1024,
    });
    for (const item of items) {
      check(
        matches(binding, item.head?.repo) &&
          matches(binding, item.base?.repo) &&
          item.head.ref === row.branch &&
          ['open', 'closed'].includes(item.state),
      );
      pulls.push({
        number: item.number,
        sourceBranch: item.head.ref,
        targetBranch: item.base.ref,
        state: item.state,
        markers: deliveryMarkers(item.body),
      });
    }
    if (!more) break;
  }
  return selectDeliveryPr(pulls, {
    ...row,
    marker: row.deliveryMarker,
    requested: !!row.createRequestedAt,
  });
}

async function isAncestor(request, from, to) {
  check(oid(from) && oid(to));
  if (from === to) return true;
  const comparison = await request('/compare/' + from + '...' + to + '?per_page=1', {
    limit: 8 * 1024 * 1024,
  });
  return (
    comparison.base_commit?.sha === from &&
    comparison.merge_base_commit?.sha === from &&
    ['identical', 'ahead'].includes(comparison.status)
  );
}

async function inspect(client, binding, row, number, marker) {
  check(Number.isSafeInteger(number) && number > 0);
  const pull = await client.request('/pulls/' + number);
  check(
    pull.number === number &&
      matches(binding, pull.head?.repo) &&
      matches(binding, pull.base?.repo),
  );
  if (
    pull.head.ref !== row.branch ||
    pull.base.ref !== binding.baseBranch ||
    pull.head.sha !== row.headSha
  )
    return uncertain('The pull request branch, target or commit changed. Review it in GitHub.');
  if (marker && !deliveryMarkers(pull.body).includes(marker))
    return uncertain('GitHub could not confirm this request belongs to the run.');
  check(typeof pull.merged === 'boolean' && ['open', 'closed'].includes(pull.state));
  if (pull.merged) {
    check(pull.state === 'closed');
    const verified = await mergedUnitPrDelivered({
      acceptedHeadSha: row.headSha,
      status: { state: 'merged', headSha: pull.head.sha, mergeResultSha: pull.merge_commit_sha },
      targetRef: await client.head(binding.baseBranch),
      isAncestor: (from, to) => isAncestor(client.request, from, to),
    });
    if (!verified) return uncertain('The merge could not be verified on the original base branch.');
  }
  return {
    status: 'succeeded',
    prState: pull.merged ? 'merged' : pull.state,
    draft: pull.state === 'open' && pull.draft === true,
    pr: {
      repoId: row.repoId,
      provider: 'github',
      branch: row.branch,
      baseBranch: row.baseBranch,
      prNumber: number,
      prUrl: 'https://github.com/' + binding.repo + '/pull/' + number,
      ...(Number.isFinite(Date.parse(pull.created_at)) && {
        createdAt: new Date(pull.created_at).toISOString(),
      }),
    },
  };
}

// The source and target belong to the pinned run. Neither an editable PR
// description nor a provider response can redirect an operation elsewhere.
function validate(binding, row) {
  check(
    binding.repo === row.repoId &&
      binding.baseBranch === row.baseBranch &&
      row.branch.startsWith('aidlc/') &&
      row.branch !== binding.baseBranch &&
      oid(row.headSha),
  );
}

export function createGitHubDelivery(access) {
  async function repository(binding, contents, pulls) {
    return githubRepository(binding, await access(binding.projectId, binding, contents, pulls));
  }

  async function publish(binding, row, beforeCreate) {
    validate(binding, row);
    const client = await repository(binding, 'read', 'read');
    if (row.pr) return inspect(client, binding, row, row.pr.prNumber);
    const selected = await discover(client.request, binding, row);
    if (selected.kind === 'open' || selected.kind === 'own')
      return inspect(
        client,
        binding,
        row,
        selected.pr.number,
        selected.kind === 'own' && row.deliveryMarker,
      );
    if (selected.kind !== 'none')
      return uncertain(
        'Review the existing GitHub requests. Their ownership or target could not be confirmed.',
      );
    const writer = await repository(binding, 'read', 'write');
    if ((await writer.head(row.branch)) !== row.headSha)
      return uncertain('The published branch changed. Review it in GitHub.');
    check(await writer.head(binding.baseBranch));
    // Record intent before POST. Even a lost response followed by an immediate
    // close can be recovered from GitHub's full history on the next pass.
    const marker = await beforeCreate();
    check(marker);
    const created = await writer.request('/pulls', {
      body: {
        head: row.branch,
        base: row.baseBranch,
        draft: true,
        title: 'Review hosted intent ' + row.branch.slice('aidlc/'.length),
        body: withDeliveryMarker('Review the changes from the completed intent workflow.', marker),
      },
    });
    return inspect(client, binding, row, created.number, marker);
  }

  async function cleanup(binding, row, units, beforeDelete) {
    validate(binding, row);
    const client = await repository(binding, 'write', 'read');
    const { request, head } = client;
    const repo = await request('');
    check(matches(binding, repo) && repo.node_id && repo.default_branch);
    if (row.status === 'no_change') {
      if (!(await isAncestor(request, row.headSha, await head(binding.baseBranch))))
        return 'retained';
    } else {
      check(row.status === 'succeeded' && row.prState === 'merged');
      const verified = await inspect(client, binding, row, row.pr.prNumber);
      check(verified.prState === 'merged');
    }
    const refUpdates = [];
    for (const { branch, sha } of [...units, { branch: row.branch, sha: row.headSha }]) {
      check(
        oid(sha) &&
          (branch === row.branch ? sha === row.headSha : branch.startsWith(row.branch + '--s')),
      );
      const tip = await head(branch);
      if (!tip) continue;
      if (
        tip !== sha ||
        branch === repo.default_branch ||
        !(await isAncestor(request, sha, row.headSha))
      )
        return 'retained';
      const info = await request('/branches/' + branch);
      if (info.name !== branch || info.protected !== false || info.commit?.sha !== sha)
        return 'retained';
      for (const filter of [{ head: source(binding, branch) }, { base: branch }]) {
        const search = new URLSearchParams({ state: 'open', per_page: '1', ...filter });
        const { items, more } = await request('/pulls?' + search, { list: true });
        if (items.length || more) return 'retained';
      }
      refUpdates.push({ name: 'refs/heads/' + branch, beforeOid: sha, afterOid: '0'.repeat(40) });
    }
    if (!refUpdates.length) return 'removed';
    await beforeDelete();
    // REST DELETE has no expected-old-OID precondition. GitHub checks every
    // ref in this mutation atomically, including races after our last GET.
    const result = await request('/graphql', {
      body: {
        query:
          'mutation Cleanup($input: UpdateRefsInput!) { updateRefs(input: $input) { clientMutationId } }',
        variables: { input: { repositoryId: repo.node_id, refUpdates } },
      },
    });
    check(!result.errors?.length && result.data?.updateRefs);
    for (const update of refUpdates)
      check((await head(update.name.slice('refs/heads/'.length))) === null);
    return 'removed';
  }
  function syncIssue(task, beforeWrite) {
    // A review pass and an issue update are separate timer claims. A force
    // push can invalidate an earlier merge even between comment and close.
    return syncGitHubIssue(access, task, async () => {
      if (task.tracker.state === 'PR_MERGED') {
        check(task.repositories.length === task.bindings.length);
        for (const [i, row] of task.repositories.entries()) {
          const binding = task.bindings[i];
          validate(binding, row);
          if (row.status === 'no_change') continue;
          const reader = await repository(binding, 'read', 'read');
          const verified = await inspect(reader, binding, row, row.pr.prNumber);
          check(verified.prState === 'merged');
        }
      }
      await beforeWrite();
    });
  }
  return { publish, cleanup, syncIssue };
}
