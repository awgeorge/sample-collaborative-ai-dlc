import { execFile } from 'node:child_process';
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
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

const run = promisify(execFile);
const installed = fileURLToPath(new URL('../infra/azure/.terraform/providers/', import.meta.url));

// Derive references from the reviewed root alone. Never interpolate operator
// inputs into HCL. The CI plan also supplies a realistic preflight fixture.
export async function addPreflightOutputs(cwd) {
  const names = new Set();
  for (const file of await readdir(cwd)) {
    if (!file.endsWith('.tf')) continue;
    const module = await readFile(path.join(cwd, file), 'utf8');
    for (const [, name] of module.matchAll(/^variable\s+"([a-z][a-z0-9_]*)"\s*\{/gm))
      names.add(name);
  }
  const fields = Array.from(names, (name) => `    ${name} = var.${name}`).join('\n');
  await writeFile(
    path.join(cwd, 'preflight.tf'),
    `output "preflight_inputs" {
  value = {
${fields}
  }
}
output "preflight_github" {
  value = local.intent_github_controller_settings
}
`,
  );
  return names;
}

// No remote state, real Azure requests, CLI overrides, credentials or automatic tfvars.
// Keep both the plan and Terraform diagnostics off the terminal.
export async function mockAzureFoundation({ value, bytes }, providers = installed, execute = run) {
  const cwd = await mkdtemp(path.join(tmpdir(), 'azure-preflight-'));
  const terraform = async (...args) =>
    execute('terraform', args, {
      cwd,
      timeout: 120000,
      maxBuffer: 32 * 1024 * 1024,
      env: {
        PATH: process.env.PATH,
        HOME: cwd,
        CHECKPOINT_DISABLE: '1',
        TF_INPUT: '0',
        TF_IN_AUTOMATION: 'true',
      },
    });
  try {
    await copyAzureFoundation(cwd);
    await writeFile(
      path.join(cwd, 'preflight_override.tf'),
      'terraform {\n  backend "local" {}\n}\n',
    );
    const names = await addPreflightOutputs(cwd);
    if (Object.keys(value).some((name) => !names.has(name)))
      return { invalid: 'Unknown Terraform input' };
    await writeFile(
      path.join(cwd, 'preflight.tftest.hcl'),
      `mock_provider "azurerm" {}
run "preflight" {
  command = plan
}
`,
    );
    await writeFile(path.join(cwd, 'inputs.tfvars.json'), bytes, { mode: 0o600 });
    await terraform('init', '-input=false', '-lockfile=readonly', '-plugin-dir=' + providers);
    let stdout;
    try {
      ({ stdout } = await terraform(
        'test',
        '-filter=preflight.tftest.hcl',
        '-var-file=inputs.tfvars.json',
        '-json',
        '-verbose',
      ));
    } catch (error) {
      // Terraform diagnostics can contain values. Only return variable
      // names declared in the trusted module, never the diagnostic text.
      const invalid = new Set();
      for (const line of error.stdout.trim().split('\n')) {
        const diagnostic = JSON.parse(line).diagnostic;
        for (const { traversal } of diagnostic?.snippet?.values ?? []) {
          const name = traversal.split('.')[1];
          if (names.has(name)) invalid.add(name);
        }
      }
      return {
        invalid: invalid.size
          ? 'Check Terraform inputs: ' + [...invalid].join(', ')
          : 'Check required Terraform inputs and their types',
      };
    }
    let outputs, summary;
    for (const line of stdout.trim().split('\n')) {
      const event = JSON.parse(line);
      if (event.test_plan) outputs = event.test_plan.output_changes;
      if (event.test_summary) summary = event.test_summary;
    }
    if (summary?.status !== 'pass' || summary.passed !== 1 || !outputs?.preflight_inputs?.after)
      throw new Error('Incomplete Terraform preflight');
    return { inputs: outputs.preflight_inputs.after, github: outputs.preflight_github.after };
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}
