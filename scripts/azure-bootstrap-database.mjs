import { hash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import {
  createDatabase,
  migrateDatabase,
  reviewDatabaseSchema,
  transaction,
  verifyDatabase,
} from '../lambda/shared/platform/postgres/database.js';
import { releaseGroup, uuid } from './azure-release-identity.mjs';
import { requireFields } from '../lambda/shared/platform/contracts.js';

// A named Terraform output, never a connection string or caller-supplied SQL.
const services = [
  'control',
  'broker',
  'quorum',
  'yjs',
  'intent-controller',
  'intent-gateway',
  'intent-broker',
  'intent-drain',
  'quorum-drain',
];
export function checkBootstrapBinding(binding) {
  requireFields(binding, [
    'prefix',
    'subscription_id',
    'tenant_id',
    'admin',
    'publisher',
    'principals',
    'quorum_activation',
  ]);
  const { prefix, admin, publisher, principals } = binding;
  requireFields(admin, ['name', 'client_id', 'object_id']);
  requireFields(publisher, ['client_id', 'object_id']);
  requireFields(principals, services);
  releaseGroup({ ...binding, client_id: admin.client_id });
  const ids = [
    admin.client_id,
    admin.object_id,
    publisher.client_id,
    publisher.object_id,
    ...Object.values(principals),
  ];
  if (
    typeof prefix !== 'string' ||
    typeof admin.name !== 'string' ||
    !/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,62}$/.test(admin.name) ||
    admin.name.trim() !== admin.name ||
    ids.some((id) => typeof id !== 'string' || !uuid.test(id)) ||
    new Set(ids.map((id) => id.toLowerCase())).size !== ids.length ||
    (binding.quorum_activation !== undefined &&
      (binding.quorum_activation !== true || !principals['quorum-drain'] || !principals.quorum)) ||
    !principals.control ||
    !principals.broker ||
    ['seed', ...services].some((role) => admin.name.toLowerCase() === prefix + '-' + role)
  )
    throw new Error('Invalid database bootstrap identities');
  return binding;
}

export function operatorDatabase(binding, credential, user, database) {
  return createDatabase({
    provider: 'azure',
    max: 2,
    connectionString: `postgres://${encodeURIComponent(user)}@${binding.prefix}-postgres.postgres.database.azure.com/${database}`,
    ssl: { rejectUnauthorized: true },
    password: async () =>
      (await credential.getToken('https://ossrdbms-aad.database.windows.net/.default')).token,
    logger: { error() {} },
  });
}

export const seedUser = (binding) => binding.prefix + '-seed';

function databaseGrants(binding) {
  const grants = [];
  const grant = (name, right) => grants.push(`GRANT ${right} TO "${binding.prefix}-${name}"`);
  // Service names are fixed above. Application data access is separate
  // from login and schema verification, and never inherited from the owner.
  for (const name of ['seed', ...Object.keys(binding.principals).toSorted()]) {
    grant(name, 'CONNECT ON DATABASE aidlc');
    grant(name, 'USAGE ON SCHEMA public');
    grant(name, 'SELECT ON public.aidlc_schema');
  }
  grant('seed', 'SELECT, INSERT ON public.catalog_objects, public.catalog_releases');
  if (binding.principals['intent-drain']) {
    grant('intent-drain', 'SELECT ON public.intent_drain_status, public.intent_admission');
    grant('intent-drain', 'UPDATE (active_sha256, initialized) ON public.intent_admission');
    grant('control', 'SELECT (active_sha256) ON public.intent_admission');
  }
  if (binding.principals['quorum-drain'])
    grant('quorum-drain', 'SELECT ON public.quorum_drain_status');
  if (binding.quorum_activation) {
    grant(
      'quorum-drain',
      'SELECT (active_sha256), UPDATE (active_sha256) ON public.quorum_admission',
    );
    grant('control', 'SELECT (active_sha256) ON public.quorum_admission');
  }
  return grants;
}

export async function databasePlan(binding) {
  const schema = await reviewDatabaseSchema();
  const guards = [];
  const scripts = ['intent-drain', 'quorum-drain'].filter((name) => binding.principals[name]);
  if (binding.quorum_activation) scripts.push('quorum-activation');
  for (const name of scripts) {
    const sql = await readFile(new URL(`../infra/azure/${name}.sql`, import.meta.url), 'utf8');
    // The standalone admission script owns its transaction. Here both
    // guards and their grants share a single transaction.
    const body = name === 'intent-drain' ? sql.match(/^BEGIN;\n([\s\S]*)\nCOMMIT;\s*$/m)?.[1] : sql;
    if (!body) throw new Error('Unexpected drain guard transaction');
    guards.push({ name, body, sha256: hash('sha256', sql) });
  }
  const statements = databaseGrants(binding);
  return { schema, guards, statements };
}

// Azure manages Entra mappings on the server's postgres database. Never
// adopt a password role, reassign an existing name, or promote a login.
export async function bindPrincipals(pool, binding) {
  const { admin, principals, tenant_id, prefix, publisher } = binding;
  const roles = Object.entries({ ...principals, seed: publisher.object_id })
    .map(([name, id]) => [prefix + '-' + name, id])
    .toSorted(([a], [b]) => a.localeCompare(b));
  await transaction(pool, async (db) => {
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended('aidlc.principals', 0))");
    const list = async () =>
      (
        await db.query(`SELECT p.name,p.kind,p.oid,p.tenant,p.admin,current_user AS actor
      FROM pg_catalog.pgaadauth_list_principals(false) AS p(name,kind,oid,tenant,mfa,admin)`)
      ).rows;
    const validate = (rows, name, id, adminFlag) => {
      const matches = rows.filter(
        (r) => r.name === name || r.oid?.toLowerCase() === id.toLowerCase(),
      );
      if (!matches.length && !adminFlag) return false;
      const [row] = matches;
      if (
        matches.length !== 1 ||
        row.name !== name ||
        row.oid.toLowerCase() !== id.toLowerCase() ||
        row.tenant.toLowerCase() !== tenant_id.toLowerCase() ||
        row.kind !== 'service' ||
        row.admin !== adminFlag ||
        row.actor !== admin.name
      )
        throw new Error('Unexpected PostgreSQL principal mapping');
      return true;
    };
    const before = await list();
    validate(before, admin.name, admin.object_id, 1);
    for (const [name, id] of roles) {
      if (!validate(before, name, id, 0))
        await db.query(
          "SELECT pg_catalog.pgaadauth_create_principal_with_oid($1,$2,'service',false,false)",
          [name, id],
        );
    }
    const after = await list();
    for (const [name, id] of roles)
      if (!validate(after, name, id, 0)) throw new Error('Missing PostgreSQL principal mapping');
  });
}

// GRANT is additive. Check effective rights, including permissions inherited
// through other roles or PUBLIC, before uploading any reviewed object.
export async function verifySeedAccess(db, binding) {
  const { rows } = await db.query(
    `SELECT r.rolname FROM pg_catalog.pg_roles r
    WHERE r.rolname=$1 AND current_database()='aidlc' AND r.rolcanlogin
      AND NOT (r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication OR r.rolbypassrls)
      AND NOT has_schema_privilege(r.oid,'public','CREATE')
      AND has_table_privilege(r.oid,'public.aidlc_schema','SELECT')
      AND has_table_privilege(r.oid,'public.catalog_objects','INSERT')
      AND has_table_privilege(r.oid,'public.catalog_objects','SELECT')
      AND has_table_privilege(r.oid,'public.catalog_releases','INSERT')
      AND has_table_privilege(r.oid,'public.catalog_releases','SELECT')
      AND NOT EXISTS (
        SELECT FROM pg_catalog.pg_class c
        WHERE c.relnamespace='public'::regnamespace AND c.relkind IN ('r','p','v','m','f')
          AND (has_table_privilege(r.oid,c.oid,'DELETE,TRUNCATE,TRIGGER')
            OR has_any_column_privilege(r.oid,c.oid,'UPDATE,REFERENCES')
            OR (c.relname NOT IN ('catalog_objects','catalog_releases') AND has_any_column_privilege(r.oid,c.oid,'INSERT'))
            OR (c.relname NOT IN ('catalog_objects','catalog_releases','aidlc_schema') AND has_any_column_privilege(r.oid,c.oid,'SELECT')))
      )`,
    [seedUser(binding)],
  );
  if (rows.length !== 1) throw new Error('Unexpected methodology publisher access');
}

export async function installDatabase(pool, binding, plan) {
  await migrateDatabase(pool, { expectedSha256: plan.schema.sha256 });
  await verifyDatabase(pool);
  await transaction(pool, async (db) => {
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended('aidlc.schema', 0))");
    const names = ['seed', ...Object.keys(binding.principals)].map(
      (role) => binding.prefix + '-' + role,
    );
    const { rows } = await db.query(
      `SELECT rolname FROM pg_catalog.pg_roles
      WHERE rolname=ANY($1) AND rolcanlogin AND NOT (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls)
      AND NOT pg_has_role(rolname,current_user,'MEMBER')`,
      [names],
    );
    if (rows.length !== names.length) throw new Error('Unexpected database role privileges');
    for (const { body } of plan.guards) await db.query(body);
    for (const sql of plan.statements) await db.query(sql);
    await verifySeedAccess(db, binding);
  });
}
