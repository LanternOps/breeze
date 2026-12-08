/**
 * partner_feature_previews — real-Postgres contract (preview features per partner, #13604 W1).
 *
 * Shape 3 (partner-axis): partner_id only, NO org_id. Registered in
 * PARTNER_TENANT_TABLES only; partner purge reaches it through
 * cascadeDeletePartner's information_schema sweep, proven below.
 *
 * Partner-axis READ, system-only WRITE: a partner can read which previews are on
 * for it, but can never switch one on or off for itself.
 */
import './setup';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { db, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import { cascadeDeletePartner } from '../../services/tenantCascade';
import {
  __resetPartnerFeaturePreviewCacheForTests,
  disablePartnerFeaturePreview,
  enablePartnerFeaturePreview,
  previewKeysForPartner,
} from '../../services/partnerFeaturePreviews';

// The real previewable list ships empty in W1; the service-path cases need one key.
vi.mock('@breeze/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@breeze/shared')>();
  return { ...actual, PARTNER_PREVIEWABLE_FEATURE_KEYS: Object.freeze(['asset_circuits']) };
});

const partnerA = randomUUID();
const partnerB = randomUUID();
const orgA = randomUUID();
const adminUser = randomUUID();

function partnerContext(partnerId: string): DbAccessContext {
  return {
    scope: 'partner', orgId: null, accessibleOrgIds: [], accessiblePartnerIds: [partnerId],
    currentPartnerId: partnerId, userId: null,
  };
}

const orgContext: DbAccessContext = {
  scope: 'organization', orgId: orgA, accessibleOrgIds: [orgA],
  accessiblePartnerIds: [], currentPartnerId: partnerA, userId: null,
};

const countRows = async (partnerId: string): Promise<number> => {
  const rows = (await withSystemDbAccessContext(() => db.execute(sql`
    SELECT count(*)::int AS n FROM partner_feature_previews WHERE partner_id = ${partnerId}`))) as unknown as Array<{ n: number }>;
  return rows[0]!.n;
};

describe('partner_feature_previews — partner-axis read, system-only write', () => {
  // Shared setup truncates partners before each test, so every case reseeds.
  beforeEach(async () => {
    await withSystemDbAccessContext(async () => {
      await db.execute(sql`INSERT INTO partners (id, name, slug, currency_code, plan) VALUES
        (${partnerA}, 'Preview A', ${`preview-a-${partnerA}`}, 'USD', 'free'),
        (${partnerB}, 'Preview B', ${`preview-b-${partnerB}`}, 'USD', 'free')`);
      await db.execute(sql`INSERT INTO organizations (id, partner_id, name, slug, status, currency_code) VALUES
        (${orgA}, ${partnerA}, 'Preview Org A', ${`preview-org-a-${orgA}`}, 'active', 'USD')`);
      await db.execute(sql`INSERT INTO users (id, partner_id, email, name, status)
        VALUES (${adminUser}, ${partnerA}, ${`preview-admin-${adminUser}@example.test`}, 'Preview Admin', 'active')`);
      await db.execute(sql`INSERT INTO partner_feature_previews (partner_id, feature_key, reason)
        VALUES (${partnerA}, 'asset_circuits', 'seeded grant for partner A')`);
    });
    __resetPartnerFeaturePreviewCacheForTests();
  });

  let savedPreviewEnv: string | undefined;
  beforeEach(() => {
    savedPreviewEnv = process.env.BREEZE_PREVIEW_FEATURES;
    delete process.env.BREEZE_PREVIEW_FEATURES;
  });
  afterEach(() => {
    if (savedPreviewEnv === undefined) delete process.env.BREEZE_PREVIEW_FEATURES;
    else process.env.BREEZE_PREVIEW_FEATURES = savedPreviewEnv;
  });

  afterAll(async () => {
    await withSystemDbAccessContext(async () => {
      await db.execute(sql`DELETE FROM partner_feature_previews WHERE partner_id IN (${partnerA}, ${partnerB})`);
      await db.execute(sql`DELETE FROM users WHERE id = ${adminUser}`);
      await db.execute(sql`DELETE FROM organizations WHERE partner_id IN (${partnerA}, ${partnerB})`);
      await db.execute(sql`DELETE FROM partners WHERE id IN (${partnerA}, ${partnerB})`);
    });
  });

  it('ENABLE + FORCE RLS', async () => {
    const rows = await withSystemDbAccessContext(() => db.execute(sql`
      SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = 'partner_feature_previews'`));
    expect(rows).toEqual([{ relrowsecurity: true, relforcerowsecurity: true }]);
  });

  it('policies: one SELECT-only partner read policy and one system-only write policy', async () => {
    const rows = await withSystemDbAccessContext(() => db.execute(sql`
      SELECT policyname, cmd, permissive, qual, with_check FROM pg_policies
      WHERE schemaname = 'public' AND tablename = 'partner_feature_previews' ORDER BY policyname`)) as unknown as
      Array<{ policyname: string; cmd: string; permissive: string; qual: string | null; with_check: string | null }>;
    expect(rows.map((r) => [r.policyname, r.cmd, r.permissive])).toEqual([
      ['partner_feature_previews_partner_read', 'SELECT', 'PERMISSIVE'],
      ['partner_feature_previews_system_write', 'ALL', 'PERMISSIVE'],
    ]);
    const write = rows.find((r) => r.policyname === 'partner_feature_previews_system_write')!;
    for (const expr of [write.qual, write.with_check]) {
      expect(expr).toMatch(/breeze_current_scope\(\) = 'system'::text\) AND (public\.)?breeze_has_partner_access\(partner_id\)/);
      expect(expr).not.toMatch(/\bOR\b/);
    }
  });

  it('breeze_app holds SELECT, INSERT and DELETE, and no UPDATE', async () => {
    const rows = (await withSystemDbAccessContext(() => db.execute(sql`
      SELECT privilege_type FROM information_schema.role_table_grants
      WHERE table_schema = 'public' AND table_name = 'partner_feature_previews' AND grantee = 'breeze_app'
      ORDER BY privilege_type`))) as unknown as Array<{ privilege_type: string }>;
    const privileges = rows.map((r) => r.privilege_type);
    expect(privileges).toEqual(expect.arrayContaining(['DELETE', 'INSERT', 'SELECT']));
    // ensureAppRole's boot-time blanket GRANT re-permits UPDATE; step 5 must take it back.
    expect(privileges).not.toContain('UPDATE');
    expect(privileges).not.toContain('TRUNCATE');
  });

  it('partner A cannot INSERT its own row (42501)', async () => {
    await expect(withDbAccessContext(partnerContext(partnerA), () => db.execute(sql`
      INSERT INTO partner_feature_previews (partner_id, feature_key, reason)
      VALUES (${partnerA}, 'device_compare', 'self-grant attempt by A')`)))
      .rejects.toMatchObject({ cause: { code: '42501' } });
    expect(await countRows(partnerA)).toBe(1);
  });

  it('partner A cannot DELETE its own row (0 rows) and still reads it', async () => {
    const { deleted, visible } = await withDbAccessContext(partnerContext(partnerA), async () => ({
      deleted: await db.execute(sql`
        DELETE FROM partner_feature_previews WHERE partner_id = ${partnerA} RETURNING feature_key`),
      visible: await db.execute(sql`SELECT feature_key FROM partner_feature_previews WHERE partner_id = ${partnerA}`),
    }));
    // CONTROL: the same context sees the row, so 0 deleted is the write policy, not invisibility.
    expect(visible).toEqual([{ feature_key: 'asset_circuits' }]);
    expect(deleted).toHaveLength(0);
    expect(await countRows(partnerA)).toBe(1);
  });

  it('partner A has no UPDATE grant on its own row (42501)', async () => {
    await expect(withDbAccessContext(partnerContext(partnerA), () => db.execute(sql`
      UPDATE partner_feature_previews SET reason = 'rewritten by partner A' WHERE partner_id = ${partnerA}`)))
      .rejects.toMatchObject({ cause: { code: '42501' } });
    const rows = await withSystemDbAccessContext(() => db.execute(sql`
      SELECT reason FROM partner_feature_previews WHERE partner_id = ${partnerA}`));
    expect(rows).toEqual([{ reason: 'seeded grant for partner A' }]);
  });

  it('partner B reads none of partner A\'s rows', async () => {
    const stmt = sql`SELECT feature_key FROM partner_feature_previews WHERE partner_id = ${partnerA}`;
    // CONTROL: partner A reads its row with the same statement.
    expect(await withDbAccessContext(partnerContext(partnerA), () => db.execute(stmt))).toHaveLength(1);
    expect(await withDbAccessContext(partnerContext(partnerB), () => db.execute(stmt))).toHaveLength(0);
  });

  it('partner B cannot INSERT a partner A row (42501)', async () => {
    await expect(withDbAccessContext(partnerContext(partnerB), () => db.execute(sql`
      INSERT INTO partner_feature_previews (partner_id, feature_key, reason)
      VALUES (${partnerA}, 'device_compare', 'cross-partner attempt')`)))
      .rejects.toMatchObject({ cause: { code: '42501' } });
    expect(await countRows(partnerA)).toBe(1);
  });

  it('an organization-scope context reads zero rows directly', async () => {
    const rows = await withDbAccessContext(orgContext, () => db.execute(sql`
      SELECT feature_key FROM partner_feature_previews WHERE partner_id = ${partnerA}`));
    expect(rows).toHaveLength(0);
  });

  it('a reason under 10 characters is refused (23514)', async () => {
    await expect(withSystemDbAccessContext(() => db.execute(sql`
      INSERT INTO partner_feature_previews (partner_id, feature_key, reason)
      VALUES (${partnerB}, 'device_compare', 'too short')`)))
      .rejects.toMatchObject({ cause: { code: '23514', constraint_name: 'partner_feature_previews_reason_len_chk' } });
    // CONTROL: exactly 10 characters is accepted.
    await withSystemDbAccessContext(() => db.execute(sql`
      INSERT INTO partner_feature_previews (partner_id, feature_key, reason)
      VALUES (${partnerB}, 'device_compare', 'ten chars!')`));
    expect(await countRows(partnerB)).toBe(1);
  });

  it('an empty or over-long feature key is refused (23514)', async () => {
    for (const key of ['', 'k'.repeat(65)]) {
      await expect(withSystemDbAccessContext(() => db.execute(sql`
        INSERT INTO partner_feature_previews (partner_id, feature_key, reason)
        VALUES (${partnerB}, ${key}, 'reason long enough')`)))
        .rejects.toMatchObject({ cause: { code: '23514', constraint_name: 'partner_feature_previews_key_len_chk' } });
    }
  });

  it('one row per (partner, key): a second insert conflicts (23505)', async () => {
    await expect(withSystemDbAccessContext(() => db.execute(sql`
      INSERT INTO partner_feature_previews (partner_id, feature_key, reason)
      VALUES (${partnerA}, 'asset_circuits', 'second grant for the same key')`)))
      .rejects.toMatchObject({ cause: { code: '23505' } });
  });

  // ---- service path (Task 3) ------------------------------------------------

  it("previewKeysForPartner resolves partner A's grant from an organization-scope request context", async () => {
    const { resolved, bare } = await withDbAccessContext(orgContext, async () => ({
      resolved: await previewKeysForPartner(partnerA),
      bare: await db.execute(sql`SELECT feature_key FROM partner_feature_previews WHERE partner_id = ${partnerA}`),
    }));
    // CONTROL: the bare read in the same context is blind, so the grant can only
    // have come through the resolver's own system-context read.
    expect(bare).toHaveLength(0);
    expect(resolved).toEqual(['asset_circuits']);
    expect(await previewKeysForPartner(partnerB)).toEqual([]);
  });

  // Review focus 5: a platform administrator whose own request context is partner A
  // writes partner B. Without the runOutsideDbContext escape the nested system context
  // would keep A's settings and the write would fail 42501.
  it('enable for partner B from inside a partner-A request context changes only partner B', async () => {
    // CONTROL: partner A's context cannot write B directly.
    await expect(withDbAccessContext(partnerContext(partnerA), () => db.execute(sql`
      INSERT INTO partner_feature_previews (partner_id, feature_key, reason)
      VALUES (${partnerB}, 'asset_circuits', 'cross-partner attempt')`))).rejects.toMatchObject({ cause: { code: '42501' } });

    const result = await withDbAccessContext(partnerContext(partnerA), () =>
      enablePartnerFeaturePreview({ partnerId: partnerB, key: 'asset_circuits', reason: 'trial for partner B', enabledBy: adminUser }));
    expect(result).toEqual({ before: null });
    const rows = await withSystemDbAccessContext(() => db.execute(sql`
      SELECT partner_id, feature_key, reason, enabled_by FROM partner_feature_previews
      WHERE partner_id IN (${partnerA}, ${partnerB}) ORDER BY (partner_id = ${partnerA}) DESC`));
    expect(rows).toEqual([
      { partner_id: partnerA, feature_key: 'asset_circuits', reason: 'seeded grant for partner A', enabled_by: null },
      { partner_id: partnerB, feature_key: 'asset_circuits', reason: 'trial for partner B', enabled_by: adminUser },
    ]);
    expect(await previewKeysForPartner(partnerB)).toEqual(['asset_circuits']);

    // A repeat keeps the first grant; disable removes B's row only.
    const repeat = await enablePartnerFeaturePreview({ partnerId: partnerB, key: 'asset_circuits', reason: 'a second reason', enabledBy: adminUser });
    expect(repeat.before).toMatchObject({ key: 'asset_circuits', reason: 'trial for partner B', enabledBy: adminUser });
    const off = await withDbAccessContext(partnerContext(partnerA), () =>
      disablePartnerFeaturePreview({ partnerId: partnerB, key: 'asset_circuits' }));
    expect(off.before).toMatchObject({ key: 'asset_circuits', reason: 'trial for partner B' });
    expect(await countRows(partnerB)).toBe(0);
    expect(await countRows(partnerA)).toBe(1);
  });

  it('cascadeDeletePartner removes the rows with no hand registration', async () => {
    // CONTROL: the row exists, so a zero afterwards is evidence about the sweep.
    expect(await countRows(partnerA)).toBe(1);
    await expect(cascadeDeletePartner(partnerA, randomUUID())).resolves.toBeDefined();
    expect(await countRows(partnerA)).toBe(0);
  });
});
