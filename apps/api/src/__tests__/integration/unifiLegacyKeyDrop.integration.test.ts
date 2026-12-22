/**
 * UniFi multi-key W4 step 2 (#12279): drop `unifi_integrations.api_key_encrypted`
 * (2027-02-28-150000-unifi-integrations-drop-legacy-key.sql).
 *
 * The column holds a customer credential and the drop cannot be undone, so the
 * file first copies a key that exists ONLY there into `unifi_integration_keys`.
 * That state is reachable: a connection first made by a pre-v0.131.0 API
 * instance after the W1 backfill ran (rolling upgrade, or a rollback) has no
 * key row, and nothing since then creates one.
 *
 * Every migration case restores the column inside a rolled-back transaction
 * (fixtures/unifiLegacyKeyColumn.ts).
 */
import './setup';
import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { openUnifiKey, sealUnifiKey } from '../../services/unifi/unifiKeyService';
import { createPartner } from './db-utils';
import {
  keyRowsOf,
  legacyColumnExists,
  runMigrationFile,
  seedLegacyIntegration,
  withLegacyUnifiKeyColumn,
} from './fixtures/unifiLegacyKeyColumn';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const MIGRATION = '2027-02-28-150000-unifi-integrations-drop-legacy-key.sql';

describe('unifi_integrations legacy key drop (#12279)', () => {
  runDb('a migrated database no longer has the column; the key table keeps its own', async () => {
    const rows = await (getTestDb() as any).execute(sql`
      SELECT table_name FROM information_schema.columns
       WHERE table_schema = 'public' AND column_name = 'api_key_encrypted'
         AND table_name IN ('unifi_integrations', 'unifi_integration_keys')`);
    expect(rows.map((r: { table_name: string }) => r.table_name)).toEqual(['unifi_integration_keys']);
  });

  runDb('copies a key that exists only in the legacy column before dropping it', async () => {
    const partner = await createPartner();
    const sealed = sealUnifiKey('only-in-legacy-0001');
    await withLegacyUnifiKeyColumn(async (tx, notices) => {
      const id = await seedLegacyIntegration(tx, {
        partnerId: partner.id, legacyKey: sealed, accountLabel: '  Main  ',
        // What a sync of a connection without a key row leaves behind.
        status: 'reauth_required', lastSyncError: 'No enabled API key on this connection',
      });

      await runMigrationFile(tx, MIGRATION);

      expect(await legacyColumnExists(tx)).toBe(false);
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

  runDb('a connection that has a key row keeps it unchanged; a differing legacy value is reported, not adopted', async () => {
    const [same, differs] = [await createPartner(), await createPartner()];
    const rowKey = sealUnifiKey('row-key-1111');
    await withLegacyUnifiKeyColumn(async (tx, notices) => {
      const sameId = await seedLegacyIntegration(tx, { partnerId: same.id, legacyKey: rowKey });
      const differsId = await seedLegacyIntegration(tx, { partnerId: differs.id, legacyKey: sealUnifiKey('legacy-2222') });
      for (const [id, partnerId] of [[sameId, same.id], [differsId, differs.id]] as const) {
        await tx.execute(sql`INSERT INTO unifi_integration_keys (integration_id, partner_id, label, api_key_encrypted, status)
          VALUES (${id}::uuid, ${partnerId}::uuid, 'Global', ${rowKey}, 'connected')`);
      }

      await runMigrationFile(tx, MIGRATION);

      for (const id of [sameId, differsId]) {
        const keys = await keyRowsOf(tx, id);
        expect(keys).toHaveLength(1);
        expect(keys[0]).toMatchObject({ apiKeyEncrypted: rowKey, status: 'connected' });
      }
      const report = notices.find((n) => n.includes('differs from'));
      expect(report).toContain('1 connection(s)');
      expect(report).toContain(differsId);
      expect(report).not.toContain(sameId);
      expect(notices.some((n) => /copied \d+ key/.test(n))).toBe(false);
    });
  });

  runDb('a self-hosted connection gets no key row from a leftover cloud key', async () => {
    const partner = await createPartner();
    await withLegacyUnifiKeyColumn(async (tx, notices) => {
      const id = await seedLegacyIntegration(tx, { partnerId: partner.id, connectionType: 'self_hosted', legacyKey: sealUnifiKey('left-over') });
      await runMigrationFile(tx, MIGRATION);
      expect(await keyRowsOf(tx, id)).toHaveLength(0);
      expect(await legacyColumnExists(tx)).toBe(false);
      expect(notices.some((n) => n.includes('differs from'))).toBe(false);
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
      expect(await legacyColumnExists(tx)).toBe(false);
    });
  });

  // FORCE RLS binds the table owner. Without system scope the copy would see no
  // rows, report nothing, and the drop would destroy the key. The test client is
  // a superuser and bypasses RLS, so this case runs the file as a plain owner.
  runDb('copies the key when the migration role does not bypass RLS', async () => {
    const partner = await createPartner();
    await withLegacyUnifiKeyColumn(async (tx) => {
      const id = await seedLegacyIntegration(tx, { partnerId: partner.id, legacyKey: sealUnifiKey('plain-owner-key') });
      await tx.execute(sql.raw(`
        CREATE ROLE unifi_drop_owner NOLOGIN NOSUPERUSER NOBYPASSRLS;
        GRANT USAGE, CREATE ON SCHEMA public TO unifi_drop_owner;
        GRANT REFERENCES, SELECT ON partners, users TO unifi_drop_owner;
        ALTER TABLE unifi_integrations OWNER TO unifi_drop_owner;
        ALTER TABLE unifi_integration_keys OWNER TO unifi_drop_owner;
        SELECT set_config('breeze.scope', 'none', true);
        SET LOCAL ROLE unifi_drop_owner;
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
