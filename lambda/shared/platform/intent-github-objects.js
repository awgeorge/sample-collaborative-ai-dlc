import { createHash } from 'node:crypto';
import { githubRepository, verifyGitHub as check } from './intent-github-http.js';
import { repoCheckoutPath } from '../repo-validation.js';
import {
  checkpointEntries,
  reservedGitHubPath,
  protectedGitHubWorkflow,
  checkpointLimit,
  checkContent,
  validateEntry,
} from './intent-checkpoint.js';
import {
  checkDocumentation,
  supportedCheckProfile,
  npmProfile,
  packageMetadata,
  checkSources,
  UnsupportedCheck,
} from './intent-checks.js';
import { UnsupportedGitHubSnapshot } from './intent-github.js';

function sha(value) {
  check(typeof value === 'string' && /^[a-f0-9]{40}$/.test(value));
  return value;
}
const blobSha = (bytes) =>
  createHash('sha1')
    .update('blob ' + bytes.length + '\0')
    .update(bytes)
    .digest('hex');
const root = (repo, multi) => (multi ? 'workspace/' + repoCheckoutPath(repo) + '/' : 'workspace/');

function pathAllowed(path) {
  // The worker excludes runtime directories on capture. Never silently
  // interpret their absence as a deletion from the tracked source.
  if (reservedGitHubPath(path)) throw new UnsupportedGitHubSnapshot();
}

function files(checkpoint, prefix) {
  const result = new Map();
  for (const [name, kind, content] of checkpoint.entries) {
    if (kind === 'dir' || !name.startsWith(prefix)) continue;
    const path = name.slice(prefix.length);
    pathAllowed(path);
    result.set(path, {
      path,
      mode: kind === 'exec' ? '100755' : '100644',
      type: 'blob',
      sha: blobSha(Buffer.from(content, 'base64')),
      content,
    });
  }
  return result;
}

// Compute Git's binary tree IDs locally. This also proves that a recursive
// checkout was complete and a reconstructed tree contains exactly our files.
export function gitTreeId(entries) {
  const top = new Map();
  for (const { path, mode, sha: id } of entries) {
    const parts = path.split('/');
    const name = parts.pop();
    let current = top;
    for (const part of parts) {
      if (!current.has(part)) current.set(part, new Map());
      current = current.get(part);
    }
    check(!current.has(name));
    current.set(name, { mode, id: sha(id) });
  }
  return hashTree(top);
}
function hashTree(dir) {
  const children = [...dir].map(([name, entry]) => {
    const folder = entry instanceof Map;
    const { mode, id } = folder ? { mode: '40000', id: hashTree(entry) } : entry;
    return {
      key: Buffer.from(name + (folder ? '/' : '')),
      bytes: Buffer.concat([Buffer.from(mode + ' ' + name + '\0'), Buffer.from(id, 'hex')]),
    };
  });
  const bytes = Buffer.concat(
    children.toSorted((a, b) => Buffer.compare(a.key, b.key)).map((c) => c.bytes),
  );
  return createHash('sha1')
    .update('tree ' + bytes.length + '\0')
    .update(bytes)
    .digest('hex');
}

// Use exactly the same path mapping, modes and Git object encoding as prepare.
// Only the selected repository's TypeScript and pinned manifests reach the verifier.
export function checkProject(binding, multi, checkpoint, seed = checkpoint) {
  if (!supportedCheckProfile(binding.checks)) throw new UnsupportedCheck();
  const prefix = root(binding.repo, multi);
  const current = files(checkpoint, prefix);
  const original = files(seed, prefix);
  const sources = [];
  const diff = { added: 0, modified: 0, deleted: 0 };
  // Preserve a BOM when hashing the exact npm lockfile bytes. The workspace
  // reader also keeps the BOM, so both preview and verification see the same input.
  const decoder = new TextDecoder('utf-8', {
    fatal: true,
    ignoreBOM: binding.checks === npmProfile,
  });
  for (const [name, file] of current) {
    const before = original.get(name);
    if (!before) diff.added++;
    else if (before.sha !== file.sha || before.mode !== file.mode) diff.modified++;
    if (protectedGitHubWorkflow(name) || checkDocumentation(name)) continue;
    if (packageMetadata(name) && before?.sha !== file.sha) throw new UnsupportedCheck();
    if ((!name.endsWith('.ts') && !packageMetadata(name)) || file.mode !== '100644')
      throw new UnsupportedCheck();
    try {
      sources.push([name, decoder.decode(Buffer.from(file.content, 'base64'))]);
    } catch {
      throw new UnsupportedCheck();
    }
  }
  for (const [name, file] of original) {
    if (!current.has(name)) {
      if (packageMetadata(name)) throw new UnsupportedCheck();
      diff.deleted++;
    }
    if (
      name.startsWith('test/') &&
      name.endsWith('.test.ts') &&
      current.get(name)?.sha !== file.sha
    )
      throw new UnsupportedCheck();
  }
  sources.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const { lockSha256 } = checkSources(sources, binding.checks);
  return { sources, diff, tree: gitTreeId(current.values()), ...(lockSha256 && { lockSha256 }) };
}

export function createGitHubObjects(access) {
  async function client(projectId, binding, permissions) {
    const { head, request: send } = githubRepository(
      binding,
      await access(projectId, binding, permissions),
    );
    const request = (path, body, method) =>
      send('/git/' + path, { body, method, limit: checkpointLimit + 1024 * 1024 });
    // A lost write acknowledgement is reconciled by reading the exact ref.
    // Never move an unknown head, force a push or update a source branch.
    async function updateRef(branch, expected, next, beforeWrite) {
      check(branch.startsWith('aidlc/') && branch !== binding.baseBranch);
      const before = await head(branch);
      if (before === next) return;
      check(before === expected);
      await beforeWrite?.();
      if (expected)
        await request('refs/heads/' + branch, { sha: sha(next), force: false }, 'PATCH');
      else await request('refs', { ref: 'refs/heads/' + branch, sha: sha(next) });
      check((await head(branch)) === next);
    }
    return { request, head, updateRef };
  }

  async function pinSource(projectId, binding) {
    const { head, request } = await client(projectId, binding, 'read');
    const commit = sha(await head(binding.baseBranch));
    const source = await request('commits/' + commit);
    check(source.sha === commit);
    return { repo: binding.repo, sha: commit, tree: sha(source.tree?.sha) };
  }

  async function checkout(projectId, bindings, pins) {
    const entries = new Map();
    let remaining = checkpointLimit;
    for (const [i, binding] of bindings.entries()) {
      const { request } = await client(projectId, binding, 'read');
      const { tree, repo } = pins[i];
      check(repo === binding.repo);
      const source = await request('trees/' + sha(tree) + '?recursive=1');
      check(source.sha === tree && Array.isArray(source.tree));
      if (source.truncated || source.tree.length + entries.size > checkpointEntries)
        throw new UnsupportedGitHubSnapshot();
      check(source.truncated === false);
      const prefix = root(repo, bindings.length > 1);
      const blobs = [];
      for (const file of source.tree) {
        const { path, type, mode, size } = file;
        const name = prefix + path;
        try {
          validateEntry(name, 'file');
        } catch {
          throw new UnsupportedGitHubSnapshot();
        }
        pathAllowed(path);
        if (type === 'tree' && mode === '040000') continue;
        if (type !== 'blob' || !['100644', '100755'].includes(mode))
          throw new UnsupportedGitHubSnapshot();
        check(Number.isSafeInteger(size) && size >= 0);
        remaining -= Math.ceil(size / 3) * 4 + Buffer.byteLength(name) + 24;
        if (remaining < 0) throw new UnsupportedGitHubSnapshot();
        blobs.push(file);
      }
      check(gitTreeId(blobs) === tree);
      async function download({ path, sha: id, size, mode }) {
        const name = prefix + path;
        const parts = name.split('/');
        for (let n = 2; n < parts.length; n++) {
          const dir = parts.slice(0, n).join('/');
          entries.set(dir, [dir, 'dir', '']);
        }
        const data = await request('blobs/' + id);
        check(data.encoding === 'base64' && data.sha === id && typeof data.content === 'string');
        const bytes = Buffer.from(data.content, 'base64');
        check(bytes.length === size && blobSha(bytes) === id);
        try {
          checkContent(bytes);
        } catch {
          throw new UnsupportedGitHubSnapshot();
        }
        entries.set(name, [name, mode === '100755' ? 'exec' : 'file', bytes.toString('base64')]);
      }
      // Keep large source trees from opening an unbounded set of requests.
      for (let start = 0; start < blobs.length; start += 4)
        await Promise.all(blobs.slice(start, start + 4).map(download));
    }
    return [...entries.keys()].toSorted().map((name) => entries.get(name));
  }

  async function prepare({
    projectId,
    binding,
    multi,
    seed,
    checkpoint,
    branch,
    prior,
    initial,
    pin,
    lane,
    date,
    key,
  }) {
    const { request } = await client(projectId, binding, 'write');
    const prefix = root(binding.repo, multi);
    const original = files(seed, prefix);
    check(pin.repo === binding.repo && gitTreeId(original.values()) === pin.tree);
    const available = new Set([...original.values()].map((f) => f.sha));
    const parent = prior ?? initial ?? pin;
    const identity = {
      name: 'AI-DLC Engine',
      email: 'aidlc-engine@users.noreply.github.com',
      date,
    };
    async function commit(snapshot, base, other) {
      const current = files(snapshot, prefix);
      const tree = gitTreeId(current.values());
      // Identical edits from two lanes still need both reviewed commits
      // in the ancestry of the target.
      if (tree === base.tree && !other) return { sha: base.sha, tree };
      for (const path of new Set([...original.keys(), ...current.keys()])) {
        if (
          protectedGitHubWorkflow(path) &&
          (original.get(path)?.sha !== current.get(path)?.sha ||
            original.get(path)?.mode !== current.get(path)?.mode)
        )
          throw new UnsupportedGitHubSnapshot();
      }
      const entries = [];
      for (const { content, ...item } of current.values()) {
        if (!available.has(item.sha)) {
          const blob = await request('blobs', { content, encoding: 'base64' });
          check(blob.sha === item.sha);
          available.add(item.sha);
        }
        entries.push(item);
      }
      const created = await request('trees', { tree: entries });
      check(created.sha === tree);
      const parents = [sha(base.sha)];
      if (other && other.sha !== base.sha) parents.push(sha(other.sha));
      const message = 'chore: integrate hosted intent work\n\nAI-DLC-Operation: ' + key;
      const result = await request('commits', {
        tree,
        parents,
        message,
        author: identity,
        committer: identity,
      });
      check(
        result.tree?.sha === tree &&
          result.parents?.length === parents.length &&
          parents.every((id, i) => result.parents[i].sha === id),
      );
      return { sha: sha(result.sha), tree };
    }
    const unit = lane && (await commit(lane.checkpoint, lane.base));
    const next = await commit(checkpoint, parent, unit?.sha !== lane?.base.sha ? unit : undefined);
    return {
      repo: binding.repo,
      branch,
      expected: prior?.sha ?? null,
      ...next,
      ...(unit &&
        unit.sha !== lane.base.sha && {
          unit: { branch: lane.branch, sha: unit.sha, ...(binding.checks && { tree: unit.tree }) },
        }),
    };
  }

  async function publish(projectId, binding, result, beforeWrite) {
    const { updateRef } = await client(projectId, binding, 'write');
    check(result.repo === binding.repo);
    if (result.unit) await updateRef(result.unit.branch, null, result.unit.sha, beforeWrite);
    await updateRef(result.branch, result.expected, result.sha, beforeWrite);
    return result.sha;
  }

  async function verify(projectId, binding, result) {
    const { head } = await client(projectId, binding, 'read');
    check(result.repo === binding.repo && (await head(result.branch)) === sha(result.sha));
    if (result.unit) check((await head(result.unit.branch)) === sha(result.unit.sha));
    return result.sha;
  }
  return { pin: pinSource, checkout, prepare, publish, verify };
}
