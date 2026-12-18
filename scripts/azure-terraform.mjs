import { cp } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Stage only reviewed modules. Local overrides, provider caches, state and
// auto-loaded variable files must never enter a release plan.
export async function copyAzureFoundation(directory) {
  const source = fileURLToPath(new URL('../infra/azure/', import.meta.url));
  for (const name of [
    'main.tf',
    'bootstrap.tf',
    'collaboration.tf',
    'intent-endpoints.tf',
    'intent-host.tf',
    'intent-drain.tf',
    'intent-pool.tf',
    'intent-release.tf',
    'quorum.tf',
    'quorum-egress.tf',
    'quorum-host.tf',
    'quorum-applications.tf',
    'quorum-publication.tf',
    'variables.tf',
    'outputs.tf',
    'versions.tf',
    '.terraform.lock.hcl',
  ])
    await cp(path.join(source, name), path.join(directory, name));
}
