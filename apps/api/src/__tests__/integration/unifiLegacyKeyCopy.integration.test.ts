/**
 * UniFi multi-key W4 step 1 (#12279): code no longer uses
 * `unifi_integrations.api_key_encrypted`, and
 * 2027-02-28-140000-unifi-integrations-copy-legacy-only-keys.sql copies a key
 * that exists ONLY there into `unifi_integration_keys`. The column is
 * dropped one release later (unifiLegacyKeyDrop.integration.test.ts).
 *
 * A key only in the legacy column is reachable: a connection first made by a
 * pre-v0.131.0 API instance after the W1 backfill ran (rolling upgrade, or a
 * rollback) has no key row, and nothing since then creates one.
 *
 * Every migration case runs inside a rolled-back transaction
 * (fixtures/unifiLegacyKeyColumn.ts).
 */
import './setup';
import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { openUnifiKey, sealUnifiKey } from '../../services/unifi/unifiKeyService';
import { createPartner } from './db-utils';
import {
  keyRowsOf,
  legacyKeyOf,
  runMigrationFile,
  seedLegacyIntegration,
  withLegacyUnifiKeyColumn,
} from './fixtures/unifiLegacyKeyColumn';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const MIGRATION = '2027-02-28-140000-unifi-integrations-copy-legacy-only-keys.sql';

describe('unifi_integrations legacy-only key copy (#12279)', () => {
  runDb('copies a key that exists only in the legacy column', async () => {
    const partner = await createPartner();
    const sealed = sealUnifiKey('only-in-legacy-0001');
    await withLegacyUnifiKeyColumn(async (tx, notices) => {
      const id = await seedLegacyIntegration(tx, {
        partnerId: partner.id, legacyKey: sealed, accountLabel: '  Main  ',
        // What a sync of a connection without a key row leaves behind.
        status: 'reauth_required', lastSyncError: 'No enabled API key on this connection',
      });

      await runMigrationFile(tx, MIGRATION);

      expect(await legacyKeyOf(tx, id)).toBe(sealed); // untouched: a rollback still finds it
      const keys = await keyRowsOf(tx, id);
      expect(keys).toHaveLength(1);
      // 'pending': this key has not been synced yet, and the parent's error is not about it.
      expect(keys[0]).toMatchObject({
        partnerId: partner.id, label: 'Main', apiKeyEncrypted: sealed, isEnabled: true, status: 'pending',
        lastSyncError: null, lastSyncAt: null, keyLast4: null, lastSeenHostIds: null,
      });
      expect(openUnifiKey(keys[0]!.apiKeyEncrypted)).toBe('only-in-legacy-0001');
      expect(notices.some((n) => /copied 1 key\(s\)/.test(n))).toBe(true);
      expect(notices.join('\n')).not.toContain(sealed);
    });
  });

  runDb('a blank account label becomes Global and a long one is clamped to 100 characters', async () => {
    const [a, b] = [await createPartner(), await createPartner()];
    await withLegacyUnifiKeyColumn(async (tx) => {
      const blank = await seedLegacyIntegration(tx, { partnerId: a.id, legacyKey: sealUnifiKey('k-1'), accountLabel: '  ' });
      const long = await seedLegacyIntegration(tx, { partnerId: b.id, legacyKey: sealUnifiKey('k-2'), accountLabel: 'L'.repeat(150) });
      await runMigrationFile(tx, MIGRATION);
      expect((await keyRowsOf(tx, blank))[0]!.label).toBe('Global');
      expect((await keyRowsOf(tx, long))[0]!.label).toBe('L'.repeat(100));
    });
  });

  runDb('a connection that has a key row keeps it, whatever the legacy column holds', async () => {
    const partner = await createPartner();
    const rowKey = sealUnifiKey('row-key-1111');
    await withLegacyUnifiKeyColumn(async (tx, notices) => {
      const id = await seedLegacyIntegration(tx, { partnerId: partner.id, legacyKey: sealUnifiKey('legacy-2222') });
      await tx.execute(sql`INSERT INTO unifi_integration_keys (integration_id, partner_id, label, api_key_encrypted, status)
        VALUES (${id}::uuid, ${partner.id}::uuid, 'Fabric', ${rowKey}, 'connected')`);

      await runMigrationFile(tx, MIGRATION);

      const keys = await keyRowsOf(tx, id);
      expect(keys).toHaveLength(1);
      expect(keys[0]).toMatchObject({ label: 'Fabric', apiKeyEncrypted: rowKey, status: 'connected' });
      expect(notices.some((n) => /copied \d+ key/.test(n))).toBe(false);
    });
  });

  runDb('a self-hosted connection gets no key row from a leftover cloud key', async () => {
    const partner = await createPartner();
    await withLegacyUnifiKeyColumn(async (tx) => {
      const id = await seedLegacyIntegration(tx, { partnerId: partner.id, connectionType: 'self_hosted', legacyKey: sealUnifiKey('left-over') });
      await runMigrationFile(tx, MIGRATION);
      expect(await keyRowsOf(tx, id)).toHaveLength(0);
    });
  });

  runDb('a second run is a no-op', async () => {
    const partner = await createPartner();
    await withLegacyUnifiKeyColumn(async (tx) => {
      const id = await seedLegacyIntegration(tx, { partnerId: partner.id, legacyKey: sealUnifiKey('k-once') });
      await runMigrationFile(tx, MIGRATION);
      const first = await keyRowsOf(tx, id);
      expect(first).toHaveLength(1);
      await runMigrationFile(tx, MIGRATION);
      expect(await keyRowsOf(tx, id)).toEqual(first);
    });
  });

  runDb('does nothing on a database where the column is already gone', async () => {
    const partner = await createPartner();
    await withLegacyUnifiKeyColumn(async (tx) => {
      const id = await seedLegacyIntegration(tx, { partnerId: partner.id, legacyKey: sealUnifiKey('k-gone') });
      await tx.execute(sql`ALTER TABLE unifi_integrations DROP COLUMN api_key_encrypted`);
      await runMigrationFile(tx, MIGRATION);
      expect(await keyRowsOf(tx, id)).toHaveLength(0);
    });
  });

  // FORCE RLS binds the table owner. Without system scope the copy would see no
  // rows and report nothing. The test client is a superuser and bypasses RLS, so
  // this case runs the file as a plain owner.
  runDb('copies the key when the migration role does not bypass RLS', async () => {
    const partner = await createPartner();
    await withLegacyUnifiKeyColumn(async (tx) => {
      const id = await seedLegacyIntegration(tx, { partnerId: partner.id, legacyKey: sealUnifiKey('plain-owner-key') });
      await tx.execute(sql.raw(`
        CREATE ROLE unifi_copy_owner NOLOGIN NOSUPERUSER NOBYPASSRLS;
        GRANT USAGE, CREATE ON SCHEMA public TO unifi_copy_owner;
        GRANT REFERENCES, SELECT ON partners, users TO unifi_copy_owner;
        ALTER TABLE unifi_integrations OWNER TO unifi_copy_owner;
        ALTER TABLE unifi_integration_keys OWNER TO unifi_copy_owner;
        SELECT set_config('breeze.scope', 'none', true);
        SET LOCAL ROLE unifi_copy_owner;
      `));
      // The control: outside system scope this role sees nothing.
      expect(await tx.execute(sql`SELECT id FROM unifi_integrations`)).toHaveLength(0);

      await runMigrationFile(tx, MIGRATION);

      await tx.execute(sql.raw('RESET ROLE'));
      const keys = await keyRowsOf(tx, id);
      expect(keys.map((k) => openUnifiKey(k.apiKeyEncrypted))).toEqual(['plain-owner-key']);
    });
  });
});
