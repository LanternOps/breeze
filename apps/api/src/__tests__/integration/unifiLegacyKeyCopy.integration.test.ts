/**
 * UniFi multi-key W4 step 1 (#12279): code no longer uses
 * `unifi_integrations.api_key_encrypted`, and
 * 2027-02-28-140000-unifi-integrations-copy-legacy-only-keys.sql copies a key
 * that exists ONLY there into `unifi_integration_keys`, then clears every old
 * value that a key row of the same connection also holds. The column itself stays
 * for one release, because v0.133.0 names it in its queries.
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
import { db, withDbAccessContext } from '../../db';
import { unifiIntegrationKeys } from '../../db/schema';
import { upsertConnection } from '../../services/unifi/unifiConnectionService';
import { getSyncKeys, openUnifiKey, sealUnifiKey, updateKey } from '../../services/unifi/unifiKeyService';
import { createPartner } from './db-utils';
import {
  keyRowsOf,
  legacyKeyOf,
  runMigrationFile,
  seedLegacyIntegration,
  withLegacyUnifiKeyColumn,
} from './fixtures/unifiLegacyKeyColumn';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const MIGRATION = '2027-02-28-140000-unifi-integrations-copy-legacy-only-keys.sql';

describe('unifi_integrations legacy-only key copy (#12279)', () => {
  runDb('the legacy column stays for one release and is nullable without a default', async () => {
    const rows = await (getTestDb() as any).execute(sql`
      SELECT is_nullable, column_default FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'unifi_integrations' AND column_name = 'api_key_encrypted'`);
    expect([...rows]).toEqual([{ is_nullable: 'YES', column_default: null }]);
  });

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

      expect(await legacyKeyOf(tx, id)).toBeNull(); // the key row holds it now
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
    const differing = sealUnifiKey('legacy-2222');
    await withLegacyUnifiKeyColumn(async (tx, notices) => {
      const id = await seedLegacyIntegration(tx, { partnerId: partner.id, legacyKey: differing });
      await tx.execute(sql`INSERT INTO unifi_integration_keys (integration_id, partner_id, label, api_key_encrypted, status)
        VALUES (${id}::uuid, ${partner.id}::uuid, 'Fabric', ${rowKey}, 'connected')`);

      await runMigrationFile(tx, MIGRATION);

      const keys = await keyRowsOf(tx, id);
      expect(keys).toHaveLength(1);
      expect(keys[0]).toMatchObject({ label: 'Fabric', apiKeyEncrypted: rowKey, status: 'connected' });
      // It may be a newer reconnect by a pre-v0.131.0 instance, so it stays.
      expect(await legacyKeyOf(tx, id)).toBe(differing);
      expect(notices.some((n) => /copied \d+ key/.test(n))).toBe(false);
    });
  });

  // v0.131.x and v0.132.x copy a non-empty old value that differs from the
  // connection's only key over that key. A value left behind in both places would
  // turn into exactly that at the next key change.
  runDb('clears an old value the key row also holds, so a replaced key is not left behind', async () => {
    const [changes, reconnects, two] = [await createPartner(), await createPartner(), await createPartner()];
    await withLegacyUnifiKeyColumn(async (tx) => {
      const seed = async (partnerId: string, labels: string[]) => {
        const k1 = sealUnifiKey('K1');
        const id = await seedLegacyIntegration(tx, { partnerId, legacyKey: k1 });
        for (const label of labels) {
          // Only the last key matches: any key row of the connection counts, not just the first.
          const value = label === labels.at(-1) ? k1 : sealUnifiKey(`other-${label}`);
          await tx.insert(unifiIntegrationKeys).values({ integrationId: id, partnerId, label, apiKeyEncrypted: value, status: 'connected' });
        }
        return id;
      };
      const changed = await seed(changes.id, ['Global']);
      const reconnected = await seed(reconnects.id, ['Global']);
      const multi = await seed(two.id, ['A', 'B']);

      await runMigrationFile(tx, MIGRATION);

      const [key] = await keyRowsOf(tx, changed);
      await updateKey(tx as any, { integrationId: changed, partnerId: changes.id, keyId: key!.id, apiKey: 'K2', seenHostIds: [] });
      await upsertConnection(tx as any, reconnects.id, { baseUrl: 'https://api.ui.com', apiKey: 'K2' });
      for (const id of [changed, reconnected]) {
        expect(await legacyKeyOf(tx, id)).toBeNull();
        expect((await keyRowsOf(tx, id)).map((k) => openUnifiKey(k.apiKeyEncrypted))).toEqual(['K2']);
      }
      expect(await legacyKeyOf(tx, multi)).toBeNull();
      expect(await keyRowsOf(tx, multi)).toHaveLength(2);
    });
  });

  runDb('another connection holding the same ciphertext does not clear a differing value', async () => {
    const [a, b] = [await createPartner(), await createPartner()];
    const shared = sealUnifiKey('same-bytes');
    await withLegacyUnifiKeyColumn(async (tx) => {
      const idA = await seedLegacyIntegration(tx, { partnerId: a.id, legacyKey: shared });
      const idB = await seedLegacyIntegration(tx, { partnerId: b.id, legacyKey: null });
      await tx.insert(unifiIntegrationKeys).values([
        { integrationId: idA, partnerId: a.id, label: 'Global', apiKeyEncrypted: sealUnifiKey('current'), status: 'connected' },
        { integrationId: idB, partnerId: b.id, label: 'Global', apiKeyEncrypted: shared, status: 'connected' },
      ]);
      await runMigrationFile(tx, MIGRATION);
      expect(await legacyKeyOf(tx, idA)).toBe(shared);
    });
  });

  runDb('a self-hosted connection gets no key row from a leftover cloud key', async () => {
    const partner = await createPartner();
    await withLegacyUnifiKeyColumn(async (tx) => {
      const id = await seedLegacyIntegration(tx, { partnerId: partner.id, connectionType: 'self_hosted', legacyKey: sealUnifiKey('left-over') });
      await runMigrationFile(tx, MIGRATION);
      expect(await keyRowsOf(tx, id)).toHaveLength(0);
      // No key row holds it, so it stays. No release syncs a self-hosted connection from it.
      expect(await legacyKeyOf(tx, id)).not.toBeNull();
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
      expect(await legacyKeyOf(tx, id)).toBeNull();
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
      expect(await legacyKeyOf(tx, id)).toBeNull();
    });
  });
});

/**
 * The release where both exist: v0.133.0 may run beside this version (rolling
 * deploy) or after it (rollback). It reads key rows only, and writes the same
 * ciphertext to the legacy column and to the key row.
 */
describe('coexistence with v0.133.0 (#12279 step 1)', () => {
  const asPartner = <T>(partnerId: string, fn: () => Promise<T>) => withDbAccessContext(
    { scope: 'partner', orgId: null, accessibleOrgIds: [], accessiblePartnerIds: [partnerId], userId: null }, fn);
  const legacyOf = (id: string) => legacyKeyOf(getTestDb() as any, id);
  const keysOf = (id: string) => keyRowsOf(getTestDb() as any, id);

  runDb('a connection v0.133.0 created syncs, takes key changes and reconnects here', async () => {
    const partner = await createPartner();
    const sealed = sealUnifiKey('made-on-0133');
    // What upsertConnection in v0.133.0 writes.
    const id = await seedLegacyIntegration(getTestDb() as any, { partnerId: partner.id, legacyKey: sealed });
    await (getTestDb() as any).insert(unifiIntegrationKeys).values({
      integrationId: id, partnerId: partner.id, label: 'Global', apiKeyEncrypted: sealed, keyLast4: '0133', status: 'connected',
    });
    const [key] = await keysOf(id);

    const sync = await asPartner(partner.id, () => getSyncKeys(db, id, partner.id));
    expect(sync!.keys).toMatchObject([{ id: key!.id, apiKey: 'made-on-0133' }]);

    await asPartner(partner.id, () => updateKey(db, { integrationId: id, partnerId: partner.id, keyId: key!.id, apiKey: 'changed-here', seenHostIds: [] }));
    await asPartner(partner.id, () => upsertConnection(db, partner.id, { baseUrl: 'https://api.ui.com', apiKey: 'reconnected-here' }));
    const after = await keysOf(id);
    expect(after.map((k) => [k.id, openUnifiKey(k.apiKeyEncrypted)])).toEqual([[key!.id, 'reconnected-here']]);
    // Nothing here writes the legacy column. v0.133.0 never reads its value, so the old one is harmless there.
    expect(await legacyOf(id)).toBe(sealed);
  });

  runDb('a connection made here has a key row and an empty legacy column, which is what v0.133.0 reads', async () => {
    const partner = await createPartner();
    const conn = await asPartner(partner.id, () => upsertConnection(db, partner.id, { baseUrl: 'https://api.ui.com', apiKey: 'made-here' }));
    expect(await legacyOf(conn.id)).toBeNull();
    expect((await keysOf(conn.id)).map((k) => openUnifiKey(k.apiKeyEncrypted))).toEqual(['made-here']);
  });
});
