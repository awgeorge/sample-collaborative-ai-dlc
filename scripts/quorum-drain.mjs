import { readHttpJson } from '../lambda/shared/platform/http.js';
import { createDatabase } from '../lambda/shared/platform/postgres/database.js';
import { withQuorumDrain } from '../lambda/shared/platform/postgres/quorum-drain.js';
import { drainTarget, federatedCredential } from './azure-release-identity.mjs';

const finished = new Set(['Completed', 'Failed', 'Canceled', 'Terminated']);

async function token(credential, scope, signal) {
  const access = await credential.getToken(scope, { abortSignal: signal });
  if (!access?.token) throw new Error('Missing drain verifier credential');
  return access.token;
}

async function instances(verifier, credential, fetcher, signal) {
  const url = new URL(
    'https://' +
      verifier.storage_account +
      '.table.core.windows.net/' +
      verifier.hub_name +
      'Instances()',
  );
  // Only read status. A filter on known active states would miss new or
  // malformed states, and a single empty page does not imply end of scan.
  url.searchParams.set('$select', 'RuntimeStatus');
  const access = await token(credential, 'https://storage.azure.com/.default', signal);
  let count = 0;
  for (let page = 0; page < 100; page++) {
    const response = await fetcher(url.href, {
      method: 'GET',
      redirect: 'error',
      cache: 'no-store',
      signal,
      headers: {
        Authorization: 'Bearer ' + access,
        Accept: 'application/json;odata=nometadata',
        'x-ms-version': '2023-11-03',
        'x-ms-date': new Date().toUTCString(),
      },
    });
    if (response.status !== 200) throw new Error('Unable to verify Quorum task hub');
    const data = await readHttpJson(response, 512 * 1024);
    if (!Array.isArray(data.value) || data.nextLink || data['odata.nextLink'])
      throw new Error('Unexpected Quorum task hub response');
    for (const row of data.value) if (!finished.has(row?.RuntimeStatus)) count++;
    const partition = response.headers.get('x-ms-continuation-NextPartitionKey');
    const row = response.headers.get('x-ms-continuation-NextRowKey');
    if (partition === null && row === null) return count;
    if (!partition) throw new Error('Incomplete Quorum task hub continuation');
    url.searchParams.set('NextPartitionKey', partition);
    if (row === null) url.searchParams.delete('NextRowKey');
    else url.searchParams.set('NextRowKey', row);
  }
  throw new Error('Incomplete Quorum task hub scan');
}

async function occupied(origin, credential, fetcher, signal) {
  const access = await token(credential, 'https://dynamicsessions.io/.default', signal);
  const response = await fetcher(
    origin + '/.management/listSessions?skip=0&api-version=2025-02-02-preview',
    {
      method: 'POST',
      redirect: 'error',
      cache: 'no-store',
      signal,
      headers: { Authorization: 'Bearer ' + access },
    },
  );
  if (response.status !== 200) throw new Error('Unable to verify Quorum sessions');
  const { value, count, nextLink } = await readHttpJson(response, 1024 * 1024);
  if (!Array.isArray(value) || count !== value.length || (!count && nextLink != null))
    throw new Error('Incomplete Quorum session evidence');
  // One session is enough to block rollback. Never follow a response URL
  // with the pool credential, operate a session or report an identifier.
  return count !== 0;
}

async function databaseChecks(verifier, credential, work) {
  const pool = createDatabase({
    provider: 'azure',
    max: 1,
    connectionString:
      'postgres://' +
      verifier.database_user +
      '@' +
      verifier.database_host +
      '/' +
      verifier.database_name,
    ssl: { rejectUnauthorized: true },
    password: () =>
      token(
        credential,
        'https://ossrdbms-aad.database.windows.net/.default',
        AbortSignal.timeout(15000),
      ),
  });
  try {
    return await withQuorumDrain(pool, work);
  } finally {
    await pool.end();
  }
}

// The caller has checked both pool origins against the live ARM resources.
// Keep one admission lock across preflight, Terraform, uploads and receipt.
export async function withVerifiedDrain(
  { source, target, env, getAssertion, fetcher, log, credential, database = databaseChecks },
  work,
) {
  const verifier = drainTarget(source, JSON.parse(env.QUORUM_DRAIN_BINDING));
  const identity =
    credential ??
    federatedCredential(
      verifier,
      {
        ...env,
        AZURE_CLIENT_ID: verifier.client_id,
      },
      getAssertion,
    );
  return database(verifier, identity, async (counts) => {
    async function check() {
      const signal = AbortSignal.timeout(60000);
      const active = await instances(verifier, identity, fetcher, signal);
      const sourceOccupied = await occupied(source.pool_origin, identity, fetcher, signal);
      const targetOccupied = await occupied(target.pool_origin, identity, fetcher, signal);
      const { edits, signals, dispatches } = await counts();
      const evidence = { edits, signals, dispatches, active, sourceOccupied, targetOccupied };
      if (
        edits !== 0 ||
        signals !== 0 ||
        dispatches !== 0 ||
        active ||
        sourceOccupied ||
        targetOccupied
      ) {
        log('Quorum drain blocked ' + JSON.stringify(evidence));
        throw new Error('Quorum work remains');
      }
      return evidence;
    }
    return work({ check, verifier });
  });
}
