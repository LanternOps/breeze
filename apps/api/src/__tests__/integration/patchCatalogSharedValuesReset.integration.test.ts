/**
 * Values a device's report left on a shared catalog row before devices kept
 * their own values are reset by migration
 * 2027-02-14-150000-patch-catalog-shared-reported-values-reset.sql, so they
 * no longer decide another tenant's deferral, severity or category.
 *
 * Each case seeds a row the way the earlier ingest could have left it, shows
 * the value deciding tenant B's approval, replays the migration, and checks
 * the row and B's approval again.
 *
 * Prerequisites:
 *   pnpm test-stack up
 * Run:
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/patchCatalogSharedValuesReset.integration.test.ts
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { getTestDb } from './setup';
import { withDbAccessContext, withSystemDbAccessContext } from '../../db';
import { devicePatches, patches, thirdPartyPackageCatalog } from '../../db/schema';
import { evaluatePatchInstallEligibility } from '../../services/patchEligibility';
import { primeCatalogCache } from '../../services/thirdPartyEnrichment';
import { replayMigration } from './replayMigration';
import type { RingConfig } from '../../services/patchApprovalEvaluator';
import {
  approvedFor,
  buildUserApp,
  criticalAutoApproveRing,
  patchIdFor,
  reportPending,
  tenant,
} from './patchPerTenantFixtures';

type FixtureTenant = Awaited<ReturnType<typeof tenant>>;

async function ineligibleReasonFor(t: FixtureTenant, patchId: string, ring: RingConfig) {
  const verdict = await withDbAccessContext(
    { scope: 'organization', orgId: t.orgId, accessibleOrgIds: [t.orgId], accessiblePartnerIds: [t.partnerId], userId: null },
    () => evaluatePatchInstallEligibility({ deviceId: t.device.id, orgId: t.orgId, config: ring }),
  );
  return verdict.ineligible.find((e) => e.patchId === patchId)?.reason;
}

const MIGRATION = '2027-02-14-150000-patch-catalog-shared-reported-values-reset.sql';

function unique(prefix: string): string {
  return `${prefix}${Date.now()}${randomUUID().slice(0, 6)}`;
}

async function sharedRow(patchId: string) {
  const [row] = await getTestDb()
    .select({
      releaseDate: patches.releaseDate,
      severity: patches.severity,
      category: patches.category,
      cveIds: patches.cveIds,
      curatedCatalogId: patches.curatedCatalogId,
    })
    .from(patches)
    .where(eq(patches.id, patchId));
  if (!row) throw new Error(`no catalog row ${patchId}`);
  return row;
}

describe('shared values left by earlier reports are reset', () => {
  it('clears a release date on rows whose source never sends one and keeps Windows Update dates', async () => {
    const app = buildUserApp();
    const a = await tenant(app);
    const b = await tenant(app);
    const linuxKey = `${unique('contoso-lib')}@1.2.3`;
    const linuxEntry = { name: 'contoso-lib', externalId: linuxKey, source: 'linux', severity: 'critical', version: '1.2.3' };
    const appKey = unique('winget:Contoso.Dated');
    const appEntry = { name: 'Contoso Dated', externalId: appKey, source: 'third_party', packageId: appKey, version: '1.0.0' };
    const windowsKey = unique('KB');
    const windowsEntry = { name: `Cumulative Update ${windowsKey}`, externalId: windowsKey, source: 'microsoft', severity: 'critical' };

    expect((await reportPending(a.orgId, a.device.agentId, [linuxEntry], 'linux')).status).toBe(200);
    expect((await reportPending(a.orgId, a.device.agentId, [appEntry], 'third_party')).status).toBe(200);
    expect((await reportPending(a.orgId, a.device.agentId, [windowsEntry])).status).toBe(200);
    const linuxId = await patchIdFor(linuxKey);
    const appId = await patchIdFor(appKey);
    const windowsId = await patchIdFor(windowsKey);
    for (const id of [linuxId, appId]) {
      await getTestDb().update(patches).set({ releaseDate: '2001-01-01' }).where(eq(patches.id, id));
    }
    await getTestDb().update(patches).set({ releaseDate: '2026-01-13' }).where(eq(patches.id, windowsId));
    expect((await reportPending(b.orgId, b.device.agentId, [linuxEntry], 'linux')).status).toBe(200);

    await replayMigration(MIGRATION);

    expect((await sharedRow(linuxId)).releaseDate).toBeNull();
    expect((await sharedRow(appId)).releaseDate).toBeNull();
    expect((await sharedRow(windowsId)).releaseDate).toBe('2026-01-13');
    // B's window on the Linux package starts at B's first report: held.
    expect(await approvedFor(b, linuxId, criticalAutoApproveRing(7))).toBeUndefined();

    // Re-applying is a no-op.
    await replayMigration(MIGRATION);
    expect((await sharedRow(windowsId)).releaseDate).toBe('2026-01-13');
  });

  it('resets classification on uncurated third-party rows so a ring no longer approves on it', async () => {
    const app = buildUserApp();
    const a = await tenant(app);
    const b = await tenant(app);
    // Honest third-party reports: severity 'unknown', category 'application'.
    const entry = (key: string) => ({
      name: 'Fabrikam Classified', externalId: key, source: 'third_party', packageId: key, version: '3.0.0',
      severity: 'unknown', category: 'application',
    });
    const severityKey = unique('winget:Fabrikam.Rated');
    const categoryKey = unique('winget:Fabrikam.Categorised');
    expect((await reportPending(a.orgId, a.device.agentId, [entry(severityKey), entry(categoryKey)], 'third_party')).status).toBe(200);
    const severityId = await patchIdFor(severityKey);
    const categoryId = await patchIdFor(categoryKey);
    // As the earlier ingest and severity job could leave them: a curated
    // entry's classification chosen by a device's package id, raised by that
    // device's version.
    await getTestDb()
      .update(patches)
      .set({ severity: 'critical', cveIds: ['CVE-2000-0002'] })
      .where(eq(patches.id, severityId));
    await getTestDb().update(patches).set({ category: 'Security' }).where(eq(patches.id, categoryId));
    expect((await reportPending(b.orgId, b.device.agentId, [entry(severityKey), entry(categoryKey)], 'third_party')).status).toBe(200);

    // B approves applications only when rated critical, and security
    // updates always.
    const ring: RingConfig = {
      ringId: randomUUID(),
      sources: ['os', 'third_party'],
      categoryRules: [
        { category: 'application', autoApprove: true, autoApproveSeverities: ['critical'] },
        { category: 'Security', autoApprove: true },
      ],
      autoApprove: { enabled: true, severities: ['critical'], thirdPartyApps: true, deferralDays: 0 },
      deferralDays: 0,
      holdFailingVersions: true,
      restorePreviousOnMissing: true,
    };
    expect(await approvedFor(b, severityId, ring)).toBeDefined();
    expect(await approvedFor(b, categoryId, ring)).toBeDefined();

    await replayMigration(MIGRATION);

    expect(await sharedRow(severityId)).toMatchObject({ severity: 'unknown', category: null, cveIds: null, curatedCatalogId: null });
    expect(await sharedRow(categoryId)).toMatchObject({ severity: 'unknown', category: null, cveIds: null, curatedCatalogId: null });
    // B's own report: an unrated application, held for manual approval.
    expect(await approvedFor(b, severityId, ring)).toBeUndefined();
    expect(await approvedFor(b, categoryId, ring)).toBeUndefined();
  });

  it('keeps holding a third-party update a manual-approval rule held until its device reports its own category', async () => {
    const app = buildUserApp();
    const a = await tenant(app);
    const b = await tenant(app);
    const key = unique('winget:Fabrikam.Gated');
    const entry = {
      name: 'Fabrikam Gated', externalId: key, source: 'third_party', packageId: key, version: '2.0.0',
      severity: 'unknown', category: 'application',
    };
    expect((await reportPending(a.orgId, a.device.agentId, [entry], 'third_party')).status).toBe(200);
    expect((await reportPending(b.orgId, b.device.agentId, [entry], 'third_party')).status).toBe(200);
    const patchId = await patchIdFor(key);
    // As an earlier release left it: the category on the shared row, and B's
    // device has not reported since devices kept their own category.
    await getTestDb().update(patches).set({ category: 'application' }).where(eq(patches.id, patchId));
    await getTestDb()
      .update(devicePatches)
      .set({ reportedCategory: null })
      .where(and(eq(devicePatches.patchId, patchId), eq(devicePatches.deviceId, b.device.id)));

    // B holds applications for manual approval and otherwise lets the ring
    // approve third-party updates.
    const ring: RingConfig = {
      ringId: randomUUID(),
      sources: ['os', 'third_party'],
      categoryRules: [{ category: 'application', autoApprove: false }],
      autoApprove: { enabled: true, severities: ['critical'], thirdPartyApps: true, deferralDays: 0 },
      deferralDays: 0,
      holdFailingVersions: true,
      restorePreviousOnMissing: true,
    };
    expect(await approvedFor(b, patchId, ring)).toBeUndefined();
    expect(await ineligibleReasonFor(b, patchId, ring)).toBe('awaiting_manual_approval');

    await replayMigration(MIGRATION);

    expect((await sharedRow(patchId)).category).toBeNull();
    // No new scan: still not approved, with a reason that says why.
    expect(await approvedFor(b, patchId, ring)).toBeUndefined();
    expect(await ineligibleReasonFor(b, patchId, ring)).toBe('awaiting_device_report');

    // B's device reports again: its own category meets B's rule.
    expect((await reportPending(b.orgId, b.device.agentId, [entry], 'third_party')).status).toBe(200);
    expect(await approvedFor(b, patchId, ring)).toBeUndefined();
    expect(await ineligibleReasonFor(b, patchId, ring)).toBe('awaiting_manual_approval');
  });

  it('resets a curated row to its own entry\'s severity and category and clears its ids for the severity job', async () => {
    const app = buildUserApp();
    const a = await tenant(app);
    const curated = unique('Contoso.Reset');
    await getTestDb().insert(thirdPartyPackageCatalog).values({
      source: 'third_party',
      packageId: curated,
      vendor: 'Contoso',
      friendlyName: `Contoso Curated ${curated}`,
      category: 'application',
      defaultSeverity: 'low',
    });
    await withSystemDbAccessContext(() => primeCatalogCache());
    const key = `winget:${curated}`;
    expect((await reportPending(a.orgId, a.device.agentId, [
      { name: 'Contoso Reset', externalId: key, source: 'third_party', packageId: key, version: '1.0.0' },
    ], 'third_party')).status).toBe(200);
    const patchId = await patchIdFor(key);
    expect((await sharedRow(patchId)).curatedCatalogId).not.toBeNull();
    await getTestDb()
      .update(patches)
      .set({ severity: 'critical', category: 'Security', cveIds: ['CVE-2000-0003'] })
      .where(eq(patches.id, patchId));

    await replayMigration(MIGRATION);

    expect(await sharedRow(patchId)).toMatchObject({ severity: 'low', category: 'application', cveIds: null });
  });

  it('leaves classification on rows of other sources unchanged', async () => {
    const app = buildUserApp();
    const a = await tenant(app);
    const key = unique('KB');
    expect((await reportPending(a.orgId, a.device.agentId, [
      { name: `Cumulative Update ${key}`, externalId: key, source: 'microsoft', severity: 'critical' },
    ])).status).toBe(200);
    const patchId = await patchIdFor(key);
    await getTestDb().update(patches).set({ severity: 'important', category: 'Security Updates' }).where(eq(patches.id, patchId));

    await replayMigration(MIGRATION);

    expect(await sharedRow(patchId)).toMatchObject({ severity: 'important', category: 'Security Updates' });
  });
});
