import { deploymentDigest } from '../azure-deployment-evidence.mjs';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { BlobServiceClient } from '@azure/storage-blob';
import { it, expect } from 'vitest';
import { withQuorumDrain } from '../../lambda/shared/platform/postgres/quorum-drain.js';
import { createDatabase } from '../../lambda/shared/platform/postgres/database.js';
import { createAzureBlobStore } from '../../lambda/shared/platform/azure/blob.js';
import { filesFromCompatibilityFixture } from '../../lambda/shared/aidlc-compatibility.js';
import { buildReleaseBundle } from '../../lambda/shared/aidlc-release.js';
import { smokeAzure } from '../azure-smoke.mjs';
import { bootstrapAzure } from '../azure-bootstrap.mjs';
import { bootstrapFixture, principalFixture } from './helpers/azure-bootstrap.mjs';

it('bootstraps the managed database and publishes a reviewed methodology with a separate insert-only login', async ({
  onTestFinished,
}) => {
  const { binding, args, bundleFile, save } = bootstrapFixture(onTestFinished);
  binding.quorum_activation = true;
  binding.principals.quorum = randomUUID();
  save();
  const auth = randomUUID();
  const url = new URL(process.env.PLATFORM_TEST_DATABASE);
  const local = () => createDatabase({ provider: 'local', connectionString: url.href });
  const admin = local();
  const roles = [];
  // The platform harness owns a disposable cluster and uses aidlc_test.
  // Stop if the bootstrap database already exists.
  try {
    await admin.query('CREATE DATABASE aidlc');
  } catch (error) {
    await admin.end();
    throw error;
  }
  url.pathname = '/aidlc';
  const owner = local();
  const container = BlobServiceClient.fromConnectionString(
    process.env.PLATFORM_TEST_BLOB_CONNECTION,
  ).getContainerClient('bootstrap-' + randomUUID());
  const { pool } = principalFixture(binding, async (name) => {
    await admin.query(`CREATE ROLE "${name}" LOGIN PASSWORD '${auth}'`);
    roles.push(name);
  });
  const login = (role) => {
    const target = new URL(url);
    target.username = role;
    target.password = auth;
    return createDatabase({ provider: 'local', connectionString: target.href });
  };
  const publisher = binding.prefix + '-seed';
  const clients = [];
  let uploads = 0;
  const options = {
    env: {},
    authenticate({ client_id }) {
      clients.push(client_id);
      return client_id;
    },
    connect(_, credential, name, database) {
      if (credential === binding.admin.client_id) {
        expect(name).toBe(binding.admin.name);
        return database === 'postgres' ? pool : local();
      }
      expect(database).toBe('aidlc');
      expect(name).toBe(publisher);
      expect(credential).toBe(binding.publisher.client_id);
      return login(name);
    },
    openBlobs({ endpoint, containerName, credential }) {
      expect(credential).toBe(binding.publisher.client_id);
      expect(endpoint).toBe(`https://${binding.prefix}objects.blob.core.windows.net/`);
      expect(containerName).toBe('artifacts');
      const blobs = createAzureBlobStore({
        service: BlobServiceClient.fromConnectionString(process.env.PLATFORM_TEST_BLOB_CONNECTION),
        containerName: container.containerName,
      });
      return {
        ...blobs,
        async put(...params) {
          const ref = await blobs.put(...params);
          if (++uploads === 2) throw new Error('Lost upload acknowledgment');
          return ref;
        },
      };
    },
  };
  const approve = async (params) => {
    const review = await bootstrapAzure(params, options);
    options.env.AZURE_BOOTSTRAP_APPROVED_SHA256 = review.sha256;
    return () => bootstrapAzure([...params, '--apply'], options);
  };
  try {
    await container.create();
    const schema = await approve(args);
    expect(clients).toEqual([]);
    await schema();
    expect((await owner.query('SELECT active_sha256 FROM intent_admission')).rows).toEqual([
      { active_sha256: null },
    ]);
    await owner.query('UPDATE intent_admission SET initialized=true');
    await schema();
    expect(
      (await owner.query('SELECT initialized FROM intent_admission')).rows[0].initialized,
    ).toBe(true);
    const verifier = login(binding.prefix + '-intent-drain');
    const writer = login(publisher);
    const quorumVerifier = login(binding.prefix + '-quorum-drain');
    const control = login(binding.prefix + '-control');
    try {
      expect(
        (await verifier.query('SELECT guarded FROM intent_drain_status')).rows[0].guarded,
      ).toBe(true);
      await withQuorumDrain(
        quorumVerifier,
        async (counts, inspect, setActive) => {
          expect(await inspect()).toBeNull();
          expect(await counts()).toEqual({ edits: 0, signals: 0, dispatches: 0 });
          await setActive(null, 'a'.repeat(64));
        },
        { writable: true },
      );
      await withQuorumDrain(quorumVerifier, async (_, inspect, setActive) => {
        expect(await inspect()).toBe('a'.repeat(64));
        expect(setActive).toBeUndefined();
      });
      expect(
        (await control.query('SELECT active_sha256 FROM quorum_admission')).rows[0].active_sha256,
      ).toBe('a'.repeat(64));
      await expect(
        control.query('UPDATE quorum_admission SET active_sha256=null'),
      ).rejects.toMatchObject({ code: '42501' });
      await expect(quorumVerifier.query('SELECT * FROM process_records')).rejects.toMatchObject({
        code: '42501',
      });
      await expect(verifier.query('SELECT * FROM process_records')).rejects.toMatchObject({
        code: '42501',
      });
      for (const query of [
        'UPDATE catalog_objects SET digest=digest',
        'DELETE FROM catalog_releases',
        'SELECT * FROM intent_admission',
        'SELECT * FROM release_registry_versions',
        'SELECT * FROM executions',
      ])
        await expect(writer.query(query)).rejects.toMatchObject({ code: '42501' });
    } finally {
      await writer.end();
      await verifier.end();
      await control.end();
      await quorumVerifier.end();
    }
    const fixture = JSON.parse(
      await readFile(
        new URL(
          '../../lambda/shared/test/fixtures/aidlc-compatibility/current-stable.json',
          import.meta.url,
        ),
      ),
    );
    const profileId = 'current-stable';
    const bundle = buildReleaseBundle({
      profileId,
      files: filesFromCompatibilityFixture({ profileId, fixture }),
    });
    const bytes = JSON.stringify(bundle);
    await writeFile(bundleFile, bytes);
    const seed = await approve(['seed', '--binding', args[2], '--file', bundleFile]);
    await writeFile(bundleFile, bytes + '\n');
    await expect(seed()).rejects.toThrow(/Unapproved Azure bootstrap plan/);
    const corrupt = structuredClone(bundle);
    corrupt.objects[0].body += 'changed after review';
    await writeFile(bundleFile, JSON.stringify(corrupt));
    await expect(seed()).rejects.toThrow(/does not match its recorded bytes/);
    expect(clients).toEqual([binding.admin.client_id, binding.admin.client_id]);
    await writeFile(bundleFile, bytes);
    await owner.query(`GRANT UPDATE(digest) ON catalog_objects TO "${publisher}"`);
    await expect(seed()).rejects.toThrow(/publisher access/);
    expect(uploads).toBe(0);
    await owner.query(`REVOKE UPDATE(digest) ON catalog_objects FROM "${publisher}"`);
    await expect(seed()).rejects.toThrow(/Lost upload/);
    expect((await owner.query('SELECT * FROM catalog_releases')).rows).toEqual([]);
    const result = await seed();
    expect(result).toMatchObject({
      applied: true,
      registration: 'unchanged',
      publishedBy: binding.publisher.object_id,
      closureDigest: bundle.manifest.closureDigest,
    });
    expect(await seed()).toEqual(result);
    const smoke = () =>
      smokeAzure(['seed', '--binding', args[2], '--file', bundleFile, '--live'], {
        ...options,
        env: {
          ...options.env,
          AZURE_TENANT_ID: binding.tenant_id,
          AZURE_SUBSCRIPTION_ID: binding.subscription_id,
          AZURE_CLIENT_ID: binding.publisher.client_id,
        },
      });
    const before = uploads;
    expect(await smoke()).toMatchObject({
      verified: true,
      cloudQualified: false,
      objectsVerified: bundle.objects.length + 2,
      deploymentSha256: deploymentDigest(binding),
      verifiedAt: expect.stringMatching(/Z$/),
    });
    expect(uploads).toBe(before);
    const last = bundle.objects.at(-1).key;
    const saved = await owner.query('SELECT digest FROM catalog_objects WHERE object_key=$1', [
      last,
    ]);
    await owner.query("UPDATE catalog_objects SET digest=repeat('0',64) WHERE object_key=$1", [
      last,
    ]);
    await expect(smoke()).rejects.toThrow(/methodology blobs/);
    await owner.query('UPDATE catalog_objects SET digest=$2 WHERE object_key=$1', [
      last,
      saved.rows[0].digest,
    ]);
    await owner.query('GRANT DELETE ON catalog_objects TO "' + publisher + '"');
    await expect(smoke()).rejects.toThrow(/schema and publisher access/);
    await owner.query('REVOKE DELETE ON catalog_objects FROM "' + publisher + '"');
    const { rows } = await owner.query('SELECT data FROM catalog_releases');
    expect(rows).toHaveLength(1);
    expect(rows[0].data.publishedBy).toBe(binding.publisher.object_id);
    for (const table of ['release_registry_versions', 'release_channel_versions', 'executions'])
      expect((await owner.query('SELECT * FROM ' + table)).rows).toEqual([]);
    await owner.query("UPDATE aidlc_schema SET checksum='drift' WHERE version=1");
    await expect(seed()).rejects.toMatchObject({ code: 'SCHEMA_VERSION_MISMATCH' });
    await expect(smoke()).rejects.toThrow(/schema and publisher access/);
  } finally {
    await owner.end();
    await admin.query('DROP DATABASE aidlc');
    for (const role of roles) await admin.query(`DROP ROLE "${role}"`);
    await admin.end();
    await container.deleteIfExists();
  }
}, 60000);
