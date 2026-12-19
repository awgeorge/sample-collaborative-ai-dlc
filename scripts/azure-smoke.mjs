import { deploymentDigest } from './azure-deployment-evidence.mjs';
import { smokeDashboard } from './azure-dashboard-smoke.mjs';
import { smokeRelease } from './azure-release-smoke.mjs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createAzureBlobStore } from '../lambda/shared/platform/azure/blob.js';
import { createPostgresLibraryRepository } from '../lambda/shared/platform/postgres/catalog.js';
import { transaction, verifyDatabase } from '../lambda/shared/platform/postgres/database.js';
import { validateReleaseBundle } from '../lambda/shared/platform/release-bundle.js';
import { approvedBootstrapIdentity, planAzureBootstrap } from './azure-bootstrap.mjs';
import { operatorDatabase, seedUser, verifySeedAccess } from './azure-bootstrap-database.mjs';
import { federatedCredential, verifyReleaseIdentity } from './azure-release-identity.mjs';

const usage = `npm run azure:smoke -- seed --binding bootstrap.json --file reviewed-bundle.json --live
npm run azure:smoke -- intent <stopped|active|isolation> <candidate-directory> --live
npm run azure:smoke -- quorum <stopped|active|isolation> <candidate-directory> --live
npm run azure:smoke -- dashboard --binding smoke.json --live
Requires explicit --live. Use azure:preflight for offline checks.`;

async function seedSmoke(
  values,
  check,
  {
    env,
    authenticate = federatedCredential,
    connect = operatorDatabase,
    openBlobs = createAzureBlobStore,
  },
) {
  const approval = await check('seed approval', async () => {
    const { receipt, bundle } = await planAzureBootstrap('seed', values);
    const identity = approvedBootstrapIdentity(receipt, env);
    verifyReleaseIdentity(identity, env);
    return { receipt, identity, expected: validateReleaseBundle(bundle) };
  });
  const { receipt, expected, identity } = approval;
  const { binding, blob_endpoint, container } = receipt.target;
  const credential = await check('publisher identity', () => authenticate(identity, env));
  const pool = connect(binding, credential, seedUser(binding), 'aidlc');
  const { manifest, manifestKey, manifestText, catalogText, objects } = expected;
  try {
    await transaction(pool, async (db) => {
      await check('schema and publisher access', async () => {
        await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
        await db.query("SET LOCAL statement_timeout = '30s'");
        await verifyDatabase(db);
        await verifySeedAccess(db, binding);
      });
      await check('publication record', async () => {
        const result = await db.query(
          `SELECT data FROM catalog_releases
            WHERE manifest_key=$1 AND release_id=$2 AND importer_revision=$3 AND digest=$4`,
          [manifestKey, manifest.releaseId, manifest.importerRevision, manifest.closureDigest],
        );
        const data = result.rows[0]?.data;
        if (
          data?.manifestKey !== manifestKey ||
          data.closureDigest !== manifest.closureDigest ||
          data.publishedBy !== binding.publisher.object_id ||
          data.releaseId !== manifest.releaseId ||
          data.importerRevision !== manifest.importerRevision
        )
          throw new Error('Unexpected publication');
      });
      await check('methodology blobs', async () => {
        const blobs = openBlobs({ endpoint: blob_endpoint, containerName: container, credential });
        const { readText } = createPostgresLibraryRepository(db, { blobs });
        // The repository checks each scoped reference, byte count and digest.
        // Match the returned content against the independently reviewed input too.
        async function verify(key, text) {
          if ((await readText(key, { maxBytes: Buffer.byteLength(text) })) !== text)
            throw new Error('Unexpected methodology bytes');
        }
        await verify(manifestKey, manifestText);
        await verify(manifest.catalog.key, catalogText);
        for (const { key, body } of objects.values()) await verify(key, body);
      });
    });
  } finally {
    await pool.end();
  }
  return {
    deploymentSha256: deploymentDigest(binding),
    sha256: receipt.sha256,
    objectsVerified: objects.size + 2,
  };
}

class SmokeError extends Error {}

// A failed probe may contain an entire HTTP response, token or SQL query.
// Only fixed check names and explicitly selected evidence leave this boundary.
export async function smokeAzure(args, { env = process.env, ...services } = {}) {
  const checks = [];
  let current = 'arguments';
  async function check(name, run) {
    current = name;
    const result = await run();
    checks.push(name);
    return result;
  }
  try {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        live: { type: 'boolean' },
        binding: { type: 'string' },
        file: { type: 'string' },
      },
    });
    const [stage, state, directory] = positionals;
    if (!values.live) throw new Error();
    let evidence;
    if (
      (stage === 'intent' || stage === 'quorum') &&
      positionals.length === 3 &&
      directory &&
      !Object.hasOwn(values, 'binding') &&
      !Object.hasOwn(values, 'file') &&
      ['stopped', 'active', 'isolation'].includes(state)
    ) {
      evidence = await smokeRelease(stage, state, directory, check, { env, ...services });
    } else if (
      stage === 'dashboard' &&
      positionals.length === 1 &&
      values.binding &&
      values.file === undefined
    ) {
      evidence = await smokeDashboard(values.binding, check, { env, ...services });
    } else if (stage === 'seed' && positionals.length === 1 && values.binding && values.file) {
      evidence = await seedSmoke(values, check, { env, ...services });
    } else throw new Error();
    return {
      stage,
      checks,
      ...evidence,
      verifiedAt: new Date().toISOString(),
      verified: true,
      cloudQualified: false,
    };
  } catch {
    throw new SmokeError(
      current === 'arguments' ? usage : 'Azure smoke check failed at ' + current,
    );
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--help') console.log(usage);
  else {
    try {
      console.log(JSON.stringify(await smokeAzure(args), null, 2));
    } catch (error) {
      console.error(error instanceof SmokeError ? error.message : 'Azure smoke check failed');
      process.exitCode = 1;
    }
  }
}
