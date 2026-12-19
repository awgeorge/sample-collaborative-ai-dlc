import { hash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { canonicalJson } from '../lambda/shared/workflow-checkpoint.js';
import { releaseKeyArgs } from '../lambda/shared/aidlc-release-contract.js';
import { createAzureBlobStore } from '../lambda/shared/platform/azure/blob.js';
import { createPostgresLibraryRepository } from '../lambda/shared/platform/postgres/catalog.js';
import {
  reviewDatabaseSchema,
  verifyDatabase,
} from '../lambda/shared/platform/postgres/database.js';
import { federatedCredential } from './azure-release-identity.mjs';
import {
  bindPrincipals,
  checkBootstrapBinding,
  databasePlan,
  installDatabase,
  operatorDatabase,
  seedUser,
  verifySeedAccess,
} from './azure-bootstrap-database.mjs';
import { reviewMethodology } from './review-methodology.mjs';
import { readPlatformJson, readPlatformJsonFile } from './platform-json.mjs';

async function using(pool, work) {
  try {
    return await work(pool);
  } finally {
    await pool.end();
  }
}

export async function planAzureBootstrap(stage, values) {
  if (!['schema', 'seed'].includes(stage) || (stage === 'seed') !== (values.file !== undefined))
    throw new Error('Invalid bootstrap arguments');
  const binding = checkBootstrapBinding(
    await readPlatformJson(values.binding, {
      code: 'BOOTSTRAP_TARGET_INVALID',
      kind: 'bootstrap binding',
      maxBytes: 16384,
    }),
  );
  const { prefix } = binding;
  const target = { database: prefix + '-postgres.postgres.database.azure.com', binding };
  let plan, bundle, review;
  if (stage === 'schema') {
    plan = await databasePlan(binding);
    review = {
      schema: plan.schema,
      grants: plan.statements,
      guards: plan.guards.map(({ name, sha256 }) => ({ name, sha256 })),
    };
  } else {
    const input = await readPlatformJsonFile(values.file, {
      code: 'RELEASE_FILE_INVALID',
      kind: 'release bundle',
    });
    bundle = input.value;
    review = {
      schema: await reviewDatabaseSchema(),
      bundle_sha256: input.sha256,
      ...(await reviewMethodology(bundle)),
    };
    target.blob_endpoint = `https://${prefix}objects.blob.core.windows.net/`;
    target.container = 'artifacts';
  }
  const proposal = { version: 1, stage, target, ...review };
  const sha256 = hash('sha256', canonicalJson(proposal));
  const receipt = {
    ...proposal,
    sha256,
    applied: false,
    registration: 'unchanged',
    channels: 'unchanged',
    execution: 'not-invoked',
  };
  return { receipt, plan, bundle };
}

export function approvedBootstrapIdentity(receipt, env) {
  if (env.AZURE_BOOTSTRAP_APPROVED_SHA256 !== receipt.sha256)
    throw new Error('Unapproved Azure bootstrap plan');
  const { binding } = receipt.target;
  const { client_id } = receipt.stage === 'schema' ? binding.admin : binding.publisher;
  return { ...binding, client_id };
}

export async function bootstrapAzure(
  args,
  {
    env = process.env,
    connect = operatorDatabase,
    openBlobs = createAzureBlobStore,
    authenticate = federatedCredential,
  } = {},
) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      binding: { type: 'string' },
      file: { type: 'string' },
      apply: { type: 'boolean', default: false },
    },
  });
  const [stage] = positionals;
  if (positionals.length !== 1) throw new Error('Invalid bootstrap arguments');
  const { receipt, plan, bundle } = await planAzureBootstrap(stage, values);
  if (!values.apply) return receipt;
  const { target } = receipt;
  const { binding } = target;
  const { admin, publisher } = binding;
  const credential = authenticate(approvedBootstrapIdentity(receipt, env), env);
  const database = (user, name) => connect(binding, credential, user, name);
  if (stage === 'schema') {
    await using(database(admin.name, 'postgres'), (pool) => bindPrincipals(pool, binding));
    await using(database(admin.name, 'aidlc'), (pool) => installDatabase(pool, binding, plan));
  } else {
    await using(database(seedUser(binding), 'aidlc'), async (pool) => {
      await verifyDatabase(pool);
      await verifySeedAccess(pool, binding);
      const blobs = openBlobs({
        endpoint: target.blob_endpoint,
        containerName: target.container,
        credential,
      });
      const repository = createPostgresLibraryRepository(pool, { blobs });
      const published = await repository.publishReleaseBundle({
        bundle,
        publishedBy: publisher.object_id,
      });
      const manifest = await repository.readManifest(releaseKeyArgs(bundle.manifest));
      if (manifest?.closureDigest !== receipt.closureDigest)
        throw new Error('Unverified publication');
      receipt.publishedBy = published.publishedBy;
    });
  }
  return { ...receipt, applied: true };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--help') {
    console.log(
      'npm run azure:bootstrap -- schema|seed --binding target.json [--file bundle.json] [--apply]\nSupply --file only for seed. Preview is offline. Applying requires the approved plan SHA-256 and federated credentials.',
    );
  } else {
    try {
      console.log(JSON.stringify(await bootstrapAzure(args), null, 2));
    } catch {
      // Never echo input, SQL, identity SDK messages or service responses.
      console.error(
        args.includes('--apply')
          ? 'Azure bootstrap was not confirmed. Verify the approved plan, identity and stored state before retrying.'
          : 'Cannot review the bootstrap inputs. Check --help, the named binding and the reviewed bundle.',
      );
      process.exitCode = 1;
    }
  }
}
