import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export function bootstrapFixture(cleanup) {
  const dir = mkdtempSync(join(tmpdir(), 'bootstrap '));
  cleanup(() => rmSync(dir, { recursive: true, force: true }));
  const binding = {
    prefix: 'test' + randomUUID().slice(0, 8),
    tenant_id: randomUUID(),
    subscription_id: randomUUID(),
    admin: { name: 'Test Bootstrap', client_id: randomUUID(), object_id: randomUUID() },
    publisher: { client_id: randomUUID(), object_id: randomUUID() },
    principals: {
      control: randomUUID(),
      broker: randomUUID(),
      'intent-drain': randomUUID(),
      'quorum-drain': randomUUID(),
    },
  };
  const file = join(dir, 'target.json');
  const save = () => writeFileSync(file, JSON.stringify(binding));
  save();
  return {
    binding,
    save,
    args: ['schema', '--binding', file],
    bundleFile: join(dir, 'bundle.json'),
  };
}

// Stand in for the two Azure-only pg_catalog functions. Everything else
// can go through real PostgreSQL, including transaction boundaries.
export function principalFixture(binding, create = async () => {}) {
  const mappings = [
    {
      name: binding.admin.name,
      actor: binding.admin.name,
      kind: 'service',
      oid: binding.admin.object_id,
      tenant: binding.tenant_id,
      admin: 1,
    },
  ];
  const calls = [];
  const session = {
    async query(sql, values) {
      calls.push(sql);
      if (sql.includes('pgaadauth_list_principals')) return { rows: structuredClone(mappings) };
      if (sql.includes('pgaadauth_create_principal_with_oid')) {
        const [name, oid] = values;
        await create(name);
        mappings.push({ ...mappings[0], name, oid, admin: 0 });
      }
    },
    release() {},
  };
  return { mappings, calls, pool: { connect: async () => session, end: async () => {} } };
}
