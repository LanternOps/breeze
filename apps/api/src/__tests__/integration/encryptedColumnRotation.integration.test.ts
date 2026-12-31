/**
 * The key-rotation walker (reencryptRegisteredSecrets) against real Postgres,
 * for each kind of registered column: its compare-and-set write must be valid
 * SQL for text, text-array and jsonb columns and must actually land.
 */
import './setup';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { backupConfigs, discoveryProfiles, sites, snmpDevices } from '../../db/schema';
import { reencryptRegisteredSecrets, encryptedColumnRegistry } from '../../services/encryptedColumnRegistry';
import { verifyRegisteredSecrets } from '../../services/secretRotationVerify';
import { decryptSecret, getEncryptedSecretKeyId } from '../../services/secretCrypto';
import { getTestDb } from './setup';
import { createOrganization, createPartner } from './db-utils';

const KEY_ENV = ['APP_ENCRYPTION_KEY_ID', 'APP_ENCRYPTION_KEYRING'] as const;
const saved = Object.fromEntries(KEY_ENV.map((k) => [k, process.env[k]]));

function spec(table: string, column: string) {
  const found = encryptedColumnRegistry.find((s) => s.table === table && s.column === column);
  if (!found) throw new Error(`${table}.${column} not registered`);
  return found;
}

describe('reencryptRegisteredSecrets (real Postgres)', () => {
  beforeEach(() => {
    process.env.APP_ENCRYPTION_KEY_ID = 'rotation-test';
    process.env.APP_ENCRYPTION_KEYRING = JSON.stringify({ 'rotation-test': 'rotation-test-key-material-0123456789' });
  });
  afterEach(() => {
    for (const key of KEY_ENV) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  it('seals plaintext in text, text-array and jsonb columns', async () => {
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    const [site] = await getTestDb().insert(sites).values({ orgId: org.id, name: 'rotation site' }).returning({ id: sites.id });
    const [profile] = await getTestDb().insert(discoveryProfiles).values({
      orgId: org.id, siteId: site!.id, name: 'rotation profile', snmpCommunities: ['public-plain', 'private-plain'],
    }).returning({ id: discoveryProfiles.id });
    const [config] = await getTestDb().execute(sql`
      INSERT INTO backup_configs (org_id, name, type, provider, provider_config)
      VALUES (${org.id}::uuid, 'rotation config', 'file', 's3', ${JSON.stringify({ bucket: 'b', region: 'r', secretKey: 'plain-rotation-secret' })}::jsonb)
      RETURNING id::text AS id
    `) as unknown as Array<{ id: string }>;

    const errors: string[] = [];
    const stats = await reencryptRegisteredSecrets({
      dryRun: false,
      registry: [
        spec('discovery_profiles', 'snmp_communities'),
        spec('backup_configs', 'provider_config'),
      ],
      logger: { log: () => {}, warn: () => {}, error: (m: string) => errors.push(m) },
      // Nothing is under the active key id yet to prove it against.
      allowUnprovenActiveKey: true,
    });

    expect(errors).toEqual([]);
    expect(stats.errors).toEqual([]);
    expect(stats.contended).toBe(0);
    expect(stats.updated).toBe(2);

    const [storedProfile] = await getTestDb().select({ c: discoveryProfiles.snmpCommunities })
      .from(discoveryProfiles).where(eq(discoveryProfiles.id, profile!.id));
    expect(storedProfile!.c).toHaveLength(2);
    for (const entry of storedProfile!.c!) expect(getEncryptedSecretKeyId(entry)).toBe('rotation-test');
    expect(storedProfile!.c!.map((e) => decryptSecret(e))).toEqual(['public-plain', 'private-plain']);

    const [rawConfig] = await getTestDb().execute(sql`SELECT provider_config AS v FROM backup_configs WHERE id = ${config!.id}::uuid`) as unknown as Array<{ v: any }>;
    const stored = typeof rawConfig!.v === 'string' ? JSON.parse(rawConfig!.v) : rawConfig!.v;
    expect(getEncryptedSecretKeyId(stored.secretKey)).toBe('rotation-test');
    const [readBack] = await getTestDb().select({ p: backupConfigs.providerConfig }).from(backupConfigs).where(eq(backupConfigs.id, config!.id));
    expect(readBack!.p).toEqual({ bucket: 'b', region: 'r', secretKey: 'plain-rotation-secret' });
  });

  it('seals a plaintext text column', async () => {
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    const rows = await getTestDb().execute(sql`
      INSERT INTO snmp_devices (org_id, name, ip_address, snmp_version, community)
      VALUES (${org.id}::uuid, 'switch', '10.0.0.1', 'v2c', 'plain-community')
      RETURNING id::text AS id
    `) as unknown as Array<{ id: string }>;

    const stats = await reencryptRegisteredSecrets({
      dryRun: false,
      registry: [spec('snmp_devices', 'community')],
      logger: { log: () => {}, warn: () => {}, error: () => {} },
      // Nothing is under the active key id yet to prove it against.
      allowUnprovenActiveKey: true,
    });

    expect(stats.errors).toEqual([]);
    expect(stats.updated).toBe(1);
    const [row] = await getTestDb().select({ c: snmpDevices.community }).from(snmpDevices).where(eq(snmpDevices.id, rows[0]!.id));
    expect(getEncryptedSecretKeyId(row!.c!)).toBe('rotation-test');
    expect(decryptSecret(row!.c!)).toBe('plain-community');
  });

  // The rollback target of a release that drops a column still lists it. Real
  // DDL in a transaction that is always rolled back, with the whole registry.
  it.each([
    ['unifi_integrations', 'api_key_encrypted'],
    ['snmp_devices', 'community'],
  ])('rotation and verify skip %s.%s when the column does not exist', async (table, column) => {
    const partner = await createPartner();
    await createOrganization({ partnerId: partner.id });
    class Rollback extends Error {}
    await getTestDb().transaction(async (tx) => {
      // The whole registry is rotated here: a signing key that another file of the shard left is sealed with its key, not ours.
      await tx.execute(sql`DELETE FROM manifest_signing_keys`);
      await tx.execute(sql`ALTER TABLE ${sql.identifier(table)} DROP COLUMN ${sql.identifier(column)} CASCADE`);
      const [integration] = await tx.execute(sql`
        INSERT INTO unifi_integrations (partner_id, connection_type) VALUES (${partner.id}::uuid, 'cloud') RETURNING id::text AS id
      `) as unknown as Array<{ id: string }>;
      const [key] = await tx.execute(sql`
        INSERT INTO unifi_integration_keys (integration_id, partner_id, label, api_key_encrypted)
        VALUES (${integration!.id}::uuid, ${partner.id}::uuid, 'Global', 'plain-unifi-key') RETURNING id::text AS id
      `) as unknown as Array<{ id: string }>;
      const lines: string[] = [];
      const logger = { log: (m: string) => { lines.push(m); }, warn: (m: string) => { lines.push(m); }, error: (m: string) => { lines.push(m); } };
      const mentions = () => lines.splice(0).filter((l) => l.includes(`${table}.${column}`));

      const stats = await reencryptRegisteredSecrets({ dryRun: false, executor: tx as any, logger, allowUnprovenActiveKey: true });
      expect(stats.errors).toEqual([]);
      expect(stats.skippedMissingColumns).toEqual([`${table}.${column}`]);
      expect(mentions()).toEqual([`[secret-rotation] Skipping missing column ${table}.${column}`]);
      // The other locations were still rotated.
      const [row] = await tx.execute(sql`SELECT api_key_encrypted AS v FROM unifi_integration_keys WHERE id = ${key!.id}::uuid`) as unknown as Array<{ v: string }>;
      expect(getEncryptedSecretKeyId(row!.v)).toBe('rotation-test');

      const verify = await verifyRegisteredSecrets({ executor: tx as any, logger });
      expect(verify.errors).toEqual([]);
      expect(verify.skippedMissingColumns).toEqual([`${table}.${column}`]);
      expect(mentions()).toEqual([`[secret-rotation] Skipping missing column ${table}.${column}`]);
      expect(verify.table).toContainEqual({ location: 'unifi_integration_keys.api_key_encrypted', keyId: 'rotation-test', rows: 1 });
      expect(verify.ok).toBe(true);
      throw new Rollback();
    }).catch((err: unknown) => { if (!(err instanceof Rollback)) throw err; });
  });
});
