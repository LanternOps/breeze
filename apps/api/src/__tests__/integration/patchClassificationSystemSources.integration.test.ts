/**
 * Windows Update, Apple, Linux and custom catalog rows: each device's own
 * reported severity and category decide its approval, deferral and display,
 * never a value an earlier release left on the shared `patches` row.
 *
 * Shared severity and category on rows of these sources were only ever set by
 * device reports from before devices kept their own values (no server-side
 * classifier exists for them). Readers now ignore the
 * shared values for these sources (services/patchSeverityOverlay.ts), a
 * pending update whose device has not reported a category is held until it
 * does.
 *
 * Prerequisites:
 *   pnpm test-stack up
 * Run:
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/patchClassificationSystemSources.integration.test.ts
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import { describe, expect, it } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import { splitSqlStatements } from '../../db/autoMigrate';
import { getTestDb } from './setup';
import { withDbAccessContext, withSystemDbAccessContext } from '../../db';
import { devicePatches, patchApprovals, patches } from '../../db/schema';
import { evaluatePatchInstallEligibility } from '../../services/patchEligibility';
import { loadPatchEvidence } from '../../services/aiAgents/patchEvidence';
import { securityDevicesPage } from '../../services/portal/securityReadModel';
import type { RingConfig } from '../../services/patchApprovalEvaluator';
import {
  approvedFor,
  buildUserApp,
  criticalAutoApproveRing,
  deviceView,
  patchIdFor,
  pendingOf,
  reportPending,
  tenant,
  type Tenant,
} from './patchPerTenantFixtures';

const MIGRATIONS_DIR = join(__dirname, '../../../migrations');
const CATEGORY_INDEX_FILE = '2027-02-14-160100-device-patches-reported-category-latest-idx.sql';
const CATEGORY_INDEX = 'idx_device_patches_reported_category_latest';

function unique(prefix: string): string {
  return `${prefix}${Date.now()}${randomUUID().slice(0, 6)}`;
}

async function ineligibleReasonFor(t: Tenant, patchId: string, ring: RingConfig) {
  const verdict = await withDbAccessContext(
    { scope: 'organization', orgId: t.orgId, accessibleOrgIds: [t.orgId], accessiblePartnerIds: [t.partnerId], userId: null },
    () => evaluatePatchInstallEligibility({ deviceId: t.device.id, orgId: t.orgId, config: ring }),
  );
  return verdict.ineligible.find((e) => e.patchId === patchId)?.reason;
}

async function setShared(patchId: string, values: { severity?: 'critical' | 'important' | 'moderate' | 'low' | 'unknown'; category?: string | null }) {
  await getTestDb().update(patches).set(values).where(eq(patches.id, patchId));
}

type Classified = { id: string; severity: string | null; category: string | null; severitySource?: string | null };

async function listRow(t: Tenant, patchId: string): Promise<Classified | undefined> {
  const res = await t.client.get('/patches?limit=200');
  expect(res.status).toBe(200);
  const rows = ((await res.json()) as { data: Classified[] }).data;
  return rows.find((r) => r.id === patchId);
}

async function detail(t: Tenant, patchId: string): Promise<Classified> {
  const res = await t.client.get(`/patches/${patchId}`);
  expect(res.status).toBe(200);
  return (await res.json()) as Classified;
}

describe('classification of Windows Update, Apple, Linux and custom rows stays with each device', () => {
  it('a severity and category recorded on a Windows Update row by an earlier release no longer decide approval or display: each device\'s own report does', async () => {
    const app = buildUserApp();
    const a = await tenant(app);
    const b = await tenant(app);
    const key = unique('KB');
    const entry = (severity: string, category: string) => ({
      name: `Cumulative Update ${key}`, externalId: key, source: 'microsoft', severity, severitySource: 'vendor', category,
    });
    expect((await reportPending(a.orgId, a.device.agentId, [entry('critical', 'security')])).status).toBe(200);
    expect((await reportPending(b.orgId, b.device.agentId, [entry('low', 'application')])).status).toBe(200);
    const patchId = await patchIdFor(key);
    // As an earlier release left it: A's report recorded on the shared row.
    await setShared(patchId, { severity: 'critical', category: 'security' });

    // B approves critical updates only; B's own device rated this one low.
    expect(await approvedFor(b, patchId, criticalAutoApproveRing())).toBeUndefined();
    expect(await ineligibleReasonFor(b, patchId, criticalAutoApproveRing())).toBe('awaiting_manual_approval');
    // A's own device rated it critical: A's ring still approves it.
    expect(await approvedFor(a, patchId, criticalAutoApproveRing())).toBeDefined();

    // Every place B reads it shows B's own report.
    const own = pendingOf(await deviceView(b.client, b.device.id)).find((r) => r.id === patchId) as unknown as Classified | undefined;
    expect(own).toMatchObject({ severity: 'low', category: 'application' });
    expect(await listRow(b, patchId)).toMatchObject({ severity: 'low', category: 'application', severitySource: 'vendor' });
    expect(await detail(b, patchId)).toMatchObject({ severity: 'low', category: 'application' });

    const evidence = await withSystemDbAccessContext(() => loadPatchEvidence(b.orgId, b.partnerId));
    expect(evidence.rollup.outstandingBySeverity).toMatchObject({ critical: 0, low: 1 });
    const topPatch = evidence.sections.topNonCompliant.rows
      .flatMap((r) => r.patches ?? [])
      .find((p) => p.patchId === patchId);
    expect(topPatch?.severity).toBe('low');

    const portal = await withSystemDbAccessContext(() =>
      securityDevicesPage(b.orgId, { page: 1, limit: 50, timezone: 'UTC', now: new Date() }),
    );
    const portalDevice = portal.data.find((d) => d.id === b.device.id);
    expect(portalDevice?.pendingCriticalPatches).toBe(0);
  });

  it('holds a pending Apple update whose device has not reported a category, then lets its own category decide', async () => {
    const app = buildUserApp();
    const a = await tenant(app);
    const b = await tenant(app);
    const key = unique('macOS Security Update ');
    const entry = { name: key, externalId: key, source: 'apple', severity: 'critical', category: 'security' };
    expect((await reportPending(a.orgId, a.device.agentId, [entry], 'apple')).status).toBe(200);
    expect((await reportPending(b.orgId, b.device.agentId, [entry], 'apple')).status).toBe(200);
    const patchId = await patchIdFor(key);
    // As an earlier release left it: the category on the shared row, and B's
    // device has not reported since devices kept their own category.
    await setShared(patchId, { category: 'security' });
    await getTestDb()
      .update(devicePatches)
      .set({ reportedCategory: null })
      .where(and(eq(devicePatches.patchId, patchId), eq(devicePatches.deviceId, b.device.id)));

    // B holds security updates for manual approval and otherwise lets the
    // ring approve critical system updates.
    const ring: RingConfig = {
      ringId: randomUUID(),
      sources: ['os'],
      categoryRules: [{ category: 'security', autoApprove: false }],
      autoApprove: { enabled: true, severities: ['critical'], deferralDays: 0 },
      deferralDays: 0,
      holdFailingVersions: true,
      restorePreviousOnMissing: true,
    };
    expect(await approvedFor(b, patchId, ring)).toBeUndefined();
    expect(await ineligibleReasonFor(b, patchId, ring)).toBe('awaiting_device_report');

    // B's device reports again: its own category meets B's manual gate.
    expect((await reportPending(b.orgId, b.device.agentId, [entry], 'apple')).status).toBe(200);
    expect(await approvedFor(b, patchId, ring)).toBeUndefined();
    expect(await ineligibleReasonFor(b, patchId, ring)).toBe('awaiting_manual_approval');

    // A device whose own category is outside the gate is approved by the ring.
    const systemRing: RingConfig = { ...ring, ringId: randomUUID(), categoryRules: [{ category: 'driver', autoApprove: false }] };
    expect(await approvedFor(b, patchId, systemRing)).toBeDefined();
  });

  it('a severity recorded on a custom-source row by an earlier release no longer meets a category rule: the device\'s own report decides', async () => {
    const app = buildUserApp();
    const a = await tenant(app);
    const b = await tenant(app);
    const key = unique('custom:contoso-tool-');
    const entry = (severity: string) => ({ name: 'Contoso Tool', externalId: key, source: 'custom', severity, category: 'application' });
    expect((await reportPending(a.orgId, a.device.agentId, [entry('critical')], 'custom')).status).toBe(200);
    expect((await reportPending(b.orgId, b.device.agentId, [entry('low')], 'custom')).status).toBe(200);
    const patchId = await patchIdFor(key);
    await setShared(patchId, { severity: 'critical', category: 'application' });

    // B approves applications only when rated critical.
    const ring: RingConfig = {
      ringId: randomUUID(),
      sources: ['os', 'third_party'],
      categoryRules: [{ category: 'application', autoApprove: true, autoApproveSeverities: ['critical'] }],
      autoApprove: { enabled: true, severities: ['critical'], thirdPartyApps: true, deferralDays: 0 },
      deferralDays: 0,
      holdFailingVersions: true,
      restorePreviousOnMissing: true,
    };
    expect(await approvedFor(b, patchId, ring)).toBeUndefined();
    expect(await ineligibleReasonFor(b, patchId, ring)).toBe('awaiting_manual_approval');
    expect(await approvedFor(a, patchId, ring)).toBeDefined();
  });

  it('a manual approval does not carry a held Windows feature release past a ring that blocks feature updates', async () => {
    const app = buildUserApp();
    const b = await tenant(app);
    const title = `Windows 11, version 25H2 ${unique('')}`;
    const key = unique('FU');
    const entry = (category: string) => ({ name: title, externalId: key, source: 'microsoft', severity: 'unknown', category });
    expect((await reportPending(b.orgId, b.device.agentId, [entry('feature')])).status).toBe(200);
    const patchId = await patchIdFor(key);
    // As an earlier release left it: the category only on the shared row,
    // and B's device has not reported since devices kept their own category.
    await setShared(patchId, { category: 'feature' });
    await getTestDb()
      .update(devicePatches)
      .set({ reportedCategory: null })
      .where(and(eq(devicePatches.patchId, patchId), eq(devicePatches.deviceId, b.device.id)));
    // A partner-wide manual approval, the documented way to release a held row.
    await getTestDb().insert(patchApprovals).values({
      partnerId: b.partnerId, patchId, ringId: null, status: 'approved', approvedAt: new Date(),
    });

    // The ring blocks feature updates (the default).
    const ring: RingConfig = {
      ringId: randomUUID(), sources: ['os'], categoryRules: [], autoApprove: {}, deferralDays: 0,
      featureUpdates: { mode: 'block' },
      holdFailingVersions: true, restorePreviousOnMissing: true,
    };
    expect(await approvedFor(b, patchId, ring)).toBeUndefined();
    expect(await ineligibleReasonFor(b, patchId, ring)).toBe('blocked_by_feature_update_policy');

    // Its device reports feature: still blocked.
    expect((await reportPending(b.orgId, b.device.agentId, [entry('feature')])).status).toBe(200);
    expect(await approvedFor(b, patchId, ring)).toBeUndefined();
    expect(await ineligibleReasonFor(b, patchId, ring)).toBe('blocked_by_feature_update_policy');

    // Its device reports a category that is not feature: the approval installs it.
    expect((await reportPending(b.orgId, b.device.agentId, [entry('system')])).status).toBe(200);
    expect(await approvedFor(b, patchId, ring)).toMatchObject({ approvalReason: 'manual', category: 'system' });
  });

  it('a manually approved Windows update whose device reported neither its category nor its title waits for that device under a ring that blocks feature updates, whatever the shared title says', async () => {
    const app = buildUserApp();
    const a = await tenant(app);
    const b = await tenant(app);
    const key = unique('KB');
    const sharedTitle = `2026-10 Cumulative Update for Windows 11 Version 25H2 (${key})`;
    // A's device reports the update first, so the shared title is A's.
    const entry = (category: string) => ({ name: sharedTitle, externalId: key, source: 'microsoft', severity: 'important', category });
    expect((await reportPending(a.orgId, a.device.agentId, [entry('security')])).status).toBe(200);
    expect((await reportPending(b.orgId, b.device.agentId, [entry('security')])).status).toBe(200);
    const patchId = await patchIdFor(key);
    // As an earlier release left B's row: neither a category nor a title of its own.
    await getTestDb()
      .update(devicePatches)
      .set({ reportedCategory: null, reportedTitle: null })
      .where(and(eq(devicePatches.patchId, patchId), eq(devicePatches.deviceId, b.device.id)));
    await getTestDb().insert(patchApprovals).values({
      partnerId: b.partnerId, patchId, ringId: null, status: 'approved', approvedAt: new Date(),
    });

    const ring: RingConfig = {
      ringId: randomUUID(), sources: ['os'], categoryRules: [], autoApprove: {}, deferralDays: 0,
      featureUpdates: { mode: 'block' },
      holdFailingVersions: true, restorePreviousOnMissing: true,
    };
    expect(await approvedFor(b, patchId, ring)).toBeUndefined();
    expect(await ineligibleReasonFor(b, patchId, ring)).toBe('awaiting_device_report');
    // A ring that allows feature releases schedules it.
    expect(await approvedFor(b, patchId, { ...ring, featureUpdates: { mode: 'allow' } })).toMatchObject({ approvalReason: 'manual' });

    // B's device reports again: its own category decides, and the run takes it.
    expect((await reportPending(b.orgId, b.device.agentId, [entry('security')])).status).toBe(200);
    expect(await approvedFor(b, patchId, ring)).toMatchObject({ approvalReason: 'manual', category: 'security' });
  });

  it('re-applying the reported-category index file recovers from an interrupted concurrent build (INVALID index)', async () => {
    const app = buildUserApp();
    const a = await tenant(app);
    const kbs = [unique('KB'), unique('KB')];
    expect((await reportPending(a.orgId, a.device.agentId, kbs.map((kb) => (
      { name: `Update ${kb}`, externalId: kb, source: 'microsoft', severity: 'important', category: 'security' }
    )))).status).toBe(200);

    const categoryIndex = async () => (await getTestDb().execute(sql`
      SELECT i.indisvalid AS valid, pg_get_indexdef(i.indexrelid) AS def
        FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
       WHERE c.relname = ${CATEGORY_INDEX}`)) as unknown as Array<{ valid: boolean; def: string }>;
    const applyFile = async (conn: postgres.Sql) => {
      for (const statement of splitSqlStatements(readFileSync(join(MIGRATIONS_DIR, CATEGORY_INDEX_FILE), 'utf8'))) {
        await conn.unsafe(statement);
      }
    };

    const conn = postgres(process.env.DATABASE_URL!, { max: 1, onnotice: () => {} });
    try {
      // A real failed CREATE INDEX CONCURRENTLY under the file's index name: a
      // UNIQUE build over equal keys fails at validation and leaves it INVALID.
      await conn.unsafe(`DROP INDEX CONCURRENTLY IF EXISTS public.${CATEGORY_INDEX}`);
      await expect(conn.unsafe(
        `CREATE UNIQUE INDEX CONCURRENTLY ${CATEGORY_INDEX} ON public.device_patches ((1))`,
      )).rejects.toThrow(/could not create unique index/);
      expect((await categoryIndex()).map((r) => r.valid)).toEqual([false]);

      // The file as autoMigrate applies it: one statement at a time on one connection.
      await applyFile(conn);
      const [idx] = await categoryIndex();
      expect(idx!.valid).toBe(true);
      expect(idx!.def).toMatch(/\(patch_id, last_checked_at DESC NULLS LAST, id DESC\) WHERE \(reported_category IS NOT NULL\)/);

      // Re-applying over a valid index leaves one valid index.
      await applyFile(conn);
      expect((await categoryIndex()).map((r) => r.valid)).toEqual([true]);
    } finally {
      // Leave the stack with a valid index whatever happened above.
      if ((await categoryIndex()).some((r) => !r.valid)) {
        await conn.unsafe(`DROP INDEX CONCURRENTLY IF EXISTS public.${CATEGORY_INDEX}`);
        await conn.unsafe(
          `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${CATEGORY_INDEX} ON public.device_patches (patch_id, last_checked_at DESC NULLS LAST, id DESC) WHERE reported_category IS NOT NULL`,
        );
      }
      await conn.end({ timeout: 5 });
    }
  });
});
