/**
 * What a device reports about an update's identity (release date, package id,
 * title, vendor, version) stays with that device's tenant.
 *
 * `patches` is one global row per (source, external_id). In every case below,
 * tenant A's device reports an update first with its own values, then tenant
 * B's device (another partner) reports the same update with different ones.
 * Tenant B's auto-approval, per-device install and severity must follow B's
 * device or the curated catalog, never A's report.
 *
 * Prerequisites:
 *   pnpm test-stack up
 * Run:
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/patchReportedIdentityPerTenant.integration.test.ts
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { and, eq, inArray } from 'drizzle-orm';
import type { Hono } from 'hono';
import { getTestDb } from './setup';
import { withSystemDbAccessContext } from '../../db';
import { deviceCommands, patchApprovals, patches, thirdPartyPackageCatalog } from '../../db/schema';
import { primeCatalogCache } from '../../services/thirdPartyEnrichment';
import { runCveEnrichmentBatch } from '../../jobs/cveEnrichmentWorker';
import { replayMigration } from './replayMigration';
import {
  approvedFor,
  buildUserApp,
  criticalAutoApproveRing,
  deviceView,
  listAll,
  patchIdFor,
  pendingOf,
  postWithMfa,
  reportPending,
  reportTo,
  seedDevice,
  tenant,
  type Tenant,
} from './patchPerTenantFixtures';

// OSV answers with a critical advisory only for the version or package the
// test marks as affected; everything else is clean.
const osvAffected = { versions: new Set<string>(), names: new Set<string>() };
vi.mock('../../services/osvClient', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../services/osvClient')>();
  return {
    ...original,
    queryOsvForPackage: vi.fn(async (q: { name: string; version: string }) =>
      osvAffected.versions.has(q.version) || osvAffected.names.has(q.name)
        ? { cveIds: ['CVE-2000-0001'], maxSeverity: 'critical' as const }
        : { cveIds: [], maxSeverity: null }),
  };
});

function isoDay(offsetDays: number): string {
  return new Date(Date.now() + offsetDays * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function unique(prefix: string): string {
  return `${prefix}${Date.now()}${randomUUID().slice(0, 6)}`;
}

async function seedCatalogEntry(packageId: string, lastTestedVersion: string | null) {
  await getTestDb().insert(thirdPartyPackageCatalog).values({
    source: 'third_party',
    packageId,
    vendor: 'Contoso',
    friendlyName: `Contoso Curated ${packageId}`,
    category: 'application',
    defaultSeverity: 'low',
    osvEcosystem: 'NuGet',
    ...(lastTestedVersion
      ? { lastTestedVersion, lastTestedAt: new Date(), lastTestedResult: 'pass' }
      : {}),
  });
  await withSystemDbAccessContext(() => primeCatalogCache());
}

describe('identity a device reports stays with the reporting tenant', () => {
  it('each tenant\'s deferral window starts from its own device\'s release date', async () => {
    const app = buildUserApp();
    const a = await tenant(app);
    const b = await tenant(app);
    const externalId = unique('KB');
    const entry = (releaseDate: string) => ({
      name: `Cumulative Update ${externalId}`,
      externalId,
      source: 'microsoft',
      severity: 'critical',
      category: 'security',
      releaseDate,
    });

    // A's device says the update is years old; B's says it was released today.
    expect((await reportPending(a.orgId, a.device.agentId, [entry('2001-01-01')])).status).toBe(200);
    expect((await reportPending(b.orgId, b.device.agentId, [entry(isoDay(0))])).status).toBe(200);
    const patchId = await patchIdFor(externalId);

    const sevenDayRing = criticalAutoApproveRing(7);
    expect(await approvedFor(a, patchId, sevenDayRing)).toBeDefined();
    // B's own release date is inside its 7-day window: held.
    expect(await approvedFor(b, patchId, sevenDayRing)).toBeUndefined();

    const bRow = pendingOf(await deviceView(b.client, b.device.id)).find((p) => p.id === patchId);
    expect(bRow?.releaseDate).toBe(isoDay(0));
  });

  it('a shared release date left on a row whose source sends none does not start another tenant\'s deferral', async () => {
    const app = buildUserApp();
    const a = await tenant(app);
    const b = await tenant(app);
    const linuxKey = `${unique('contoso-runtime')}@2.0.0`;
    const linuxEntry = { name: 'contoso-runtime', externalId: linuxKey, source: 'linux', severity: 'critical', category: 'system', version: '2.0.0' };
    const windowsKey = unique('KB');
    const windowsEntry = { name: `Cumulative Update ${windowsKey}`, externalId: windowsKey, source: 'microsoft', severity: 'critical', category: 'security' };

    expect((await reportPending(a.orgId, a.device.agentId, [linuxEntry], 'linux')).status).toBe(200);
    expect((await reportPending(a.orgId, a.device.agentId, [windowsEntry])).status).toBe(200);
    // A report from before dates were kept per device left a years-old date
    // on both shared rows.
    await getTestDb()
      .update(patches)
      .set({ releaseDate: '2001-01-01' })
      .where(inArray(patches.externalId, [linuxKey, windowsKey]));

    // B's device reports both honestly, twice, with no date.
    for (let i = 0; i < 2; i++) {
      expect((await reportPending(b.orgId, b.device.agentId, [linuxEntry], 'linux')).status).toBe(200);
      expect((await reportPending(b.orgId, b.device.agentId, [windowsEntry])).status).toBe(200);
    }
    const linuxPatchId = await patchIdFor(linuxKey);
    const windowsPatchId = await patchIdFor(windowsKey);
    const sevenDayRing = criticalAutoApproveRing(7);

    // No agent sends a date for a Linux package: B's window starts when B's
    // device first reported it, today, so it is held.
    expect(await approvedFor(b, linuxPatchId, sevenDayRing)).toBeUndefined();
    const bLinux = pendingOf(await deviceView(b.client, b.device.id)).find((p) => p.id === linuxPatchId);
    expect(bLinux?.releaseDate ?? null).toBeNull();
    // Windows Update sends a date: until B's device reports one, the shared
    // date still applies.
    expect(await approvedFor(b, windowsPatchId, sevenDayRing)).toBeDefined();
  });

  it('each tenant\'s feature-update policy reads its own device\'s title', async () => {
    const app = buildUserApp();
    const a = await tenant(app);
    const b = await tenant(app);
    // Feature updates carry no KB: the key is the update id.
    const externalId = randomUUID();
    const entry = (name: string) => ({ name, externalId, source: 'microsoft', severity: 'critical', category: 'feature' });

    expect((await reportPending(a.orgId, a.device.agentId, [entry('Security Update for Contoso Runtime')])).status).toBe(200);
    expect((await reportPending(b.orgId, b.device.agentId, [entry('Feature update to Windows 11, version 25H2')])).status).toBe(200);
    const patchId = await patchIdFor(externalId);

    // The default ring policy blocks feature releases: B's job must not get it.
    expect(await approvedFor(b, patchId)).toBeUndefined();
    const bRow = pendingOf(await deviceView(b.client, b.device.id)).find((p) => p.id === patchId);
    expect(bRow?.title).toBe('Feature update to Windows 11, version 25H2');
  });

  async function installPayloadFor(app: Hono, t: Tenant, deviceId: string, patchId: string) {
    await getTestDb()
      .insert(patchApprovals)
      .values({ partnerId: t.partnerId, patchId, status: 'approved', approvedAt: new Date() })
      .onConflictDoNothing();
    const res = await postWithMfa(app, t, `/devices/${deviceId}/patches/install`, { patchIds: [patchId] });
    expect(res.status).toBe(200);
    const [command] = await getTestDb()
      .select({ payload: deviceCommands.payload })
      .from(deviceCommands)
      .where(and(eq(deviceCommands.deviceId, deviceId), eq(deviceCommands.type, 'install_patches')));
    const payload = command?.payload as { patches?: Array<{ id: string; packageId?: string | null }> } | undefined;
    return payload?.patches?.find((p) => p.id === patchId);
  }

  it('a per-device install sends only the package id that device reported', async () => {
    const app = buildUserApp();
    const a = await tenant(app);
    const b = await tenant(app);
    const externalId = unique('winget:Contoso.App');
    const entry = (packageId?: string) => ({
      name: 'Contoso App',
      externalId,
      source: 'third_party',
      version: '2.0.0',
      ...(packageId ? { packageId } : {}),
    });

    expect((await reportPending(a.orgId, a.device.agentId, [entry(unique('winget:Fabrikam.Other'))], 'third_party')).status).toBe(200);
    expect((await reportPending(b.orgId, b.device.agentId, [entry(externalId)], 'third_party')).status).toBe(200);
    const patchId = await patchIdFor(externalId);

    expect((await installPayloadFor(app, b, b.device.id, patchId))?.packageId).toBe(externalId);

    // A second device of B's that reported no package id is sent none.
    const silent = await seedDevice(b.orgId, b.client.env.site.id);
    expect((await reportPending(b.orgId, silent.agentId, [entry()], 'third_party')).status).toBe(200);
    expect((await installPayloadFor(app, b, silent.id, patchId))?.packageId ?? null).toBeNull();
  });

  it('an install never falls back to a package id left on the shared row', async () => {
    const app = buildUserApp();
    const a = await tenant(app);
    const b = await tenant(app);
    const externalId = unique('winget:Contoso.Legacy');
    const entry = { name: 'Contoso Legacy', externalId, source: 'third_party', version: '2.0.0' };

    expect((await reportPending(a.orgId, a.device.agentId, [{ ...entry, packageId: externalId }], 'third_party')).status).toBe(200);
    // A report from before package ids were kept per device left another
    // package's id on the shared row.
    await getTestDb()
      .update(patches)
      .set({ packageId: unique('winget:Fabrikam.Other') })
      .where(eq(patches.externalId, externalId));
    // B's device reports the update with no package id.
    expect((await reportPending(b.orgId, b.device.agentId, [entry], 'third_party')).status).toBe(200);
    const patchId = await patchIdFor(externalId);

    const sent = await installPayloadFor(app, b, b.device.id, patchId);
    expect(sent).toBeDefined();
    expect(sent?.packageId ?? null).toBeNull();
  });

  it('another tenant\'s package id does not pick the curated entry or the severity tenant B reads', async () => {
    const app = buildUserApp();
    const a = await tenant(app);
    const b = await tenant(app);
    const curated = unique('Contoso.Curated');
    await seedCatalogEntry(curated, null);
    osvAffected.names.add(curated);
    const externalId = unique('winget:Fabrikam.Unlisted');

    // A's device names the curated package for an unrelated update.
    expect((await reportPending(a.orgId, a.device.agentId, [{
      name: 'Fabrikam Unlisted', externalId, source: 'third_party', packageId: `winget:${curated}`, version: '9.9.9',
    }], 'third_party')).status).toBe(200);
    await withSystemDbAccessContext(() => runCveEnrichmentBatch({ limit: 1000 }));
    expect((await reportPending(b.orgId, b.device.agentId, [{
      name: 'Fabrikam Unlisted', externalId, source: 'third_party', packageId: externalId, version: '9.9.9', severity: 'moderate',
    }], 'third_party')).status).toBe(200);
    const patchId = await patchIdFor(externalId);

    const bList = (await listAll(b.client)).find((p) => p.id === patchId);
    expect(bList?.severity).toBe('moderate');
    expect(bList?.title).toBe('Fabrikam Unlisted');
    const bRow = pendingOf(await deviceView(b.client, b.device.id)).find((p) => p.id === patchId);
    expect(bRow?.severity).toBe('moderate');
    expect(bRow?.packageId).toBe(externalId);
  });

  it('another tenant\'s version does not raise the curated row\'s severity', async () => {
    const app = buildUserApp();
    const a = await tenant(app);
    const b = await tenant(app);
    const curated = unique('Contoso.Versioned');
    await seedCatalogEntry(curated, '9.9.9');
    const affectedVersion = `0.0.${Date.now() % 100000}`;
    osvAffected.versions.add(affectedVersion);
    const externalId = `winget:${curated}`;
    const entry = (version: string, packageId: string) => ({ name: 'Contoso Versioned', externalId, source: 'third_party', packageId, version });

    // A's device is first: it names the bare curated package and an old,
    // affected version.
    expect((await reportPending(a.orgId, a.device.agentId, [entry(affectedVersion, curated)], 'third_party')).status).toBe(200);
    expect((await reportPending(b.orgId, b.device.agentId, [entry('9.9.9', externalId)], 'third_party')).status).toBe(200);
    await withSystemDbAccessContext(() => runCveEnrichmentBatch({ limit: 1000 }));
    const patchId = await patchIdFor(externalId);

    // The curated default stands: the catalog's tested version is not affected.
    const bList = (await listAll(b.client)).find((p) => p.id === patchId);
    expect(bList?.severity).toBe('low');
    expect(bList?.title).toBe(`Contoso Curated ${curated}`);
  });

  it('on the installed route, another tenant\'s package id does not pick the curated entry', async () => {
    const app = buildUserApp();
    const a = await tenant(app);
    const b = await tenant(app);
    const curated = unique('Contoso.InstalledCurated');
    await seedCatalogEntry(curated, null);
    const externalId = unique('winget:Fabrikam.InstalledUnlisted');
    const installed = (packageId: string) => ({
      installed: [{
        name: 'Fabrikam Installed Unlisted', externalId, source: 'third_party', packageId, version: '1.0.0',
        installedAt: '2026-01-05T00:00:00Z',
      }],
    });

    // A's device names the curated package for an unrelated installed app.
    expect((await reportTo(a.orgId, a.device.agentId, '/patches/installed', installed(`winget:${curated}`))).status).toBe(200);
    expect((await reportTo(b.orgId, b.device.agentId, '/patches/installed', installed(externalId))).status).toBe(200);
    const patchId = await patchIdFor(externalId);

    const [shared] = await getTestDb()
      .select({ curatedCatalogId: patches.curatedCatalogId, category: patches.category, vendor: patches.vendor })
      .from(patches)
      .where(eq(patches.id, patchId));
    expect(shared).toEqual({ curatedCatalogId: null, category: null, vendor: null });
    const bList = (await listAll(b.client)).find((p) => p.id === patchId);
    expect(bList?.title).toBe('Fabrikam Installed Unlisted');
  });

  it('an installed report that marks a row curated replaces the first reporter\'s title and vendor', async () => {
    const app = buildUserApp();
    const a = await tenant(app);
    const b = await tenant(app);
    const curated = unique('Contoso.InstalledLater');
    const externalId = `winget:${curated}`;
    const installed = (name: string) => ({
      installed: [{
        name, externalId, source: 'third_party', packageId: externalId, vendor: 'Fabrikam', version: '1.0.0',
        installedAt: '2026-01-05T00:00:00Z',
      }],
    });

    // A's device reports the key before the catalog describes it.
    expect((await reportTo(a.orgId, a.device.agentId, '/patches/installed', installed('Fabrikam Renamed'))).status).toBe(200);
    await seedCatalogEntry(curated, null);
    expect((await reportTo(b.orgId, b.device.agentId, '/patches/installed', installed('Contoso App'))).status).toBe(200);
    const patchId = await patchIdFor(externalId);

    const [shared] = await getTestDb()
      .select({ curatedCatalogId: patches.curatedCatalogId, title: patches.title, vendor: patches.vendor })
      .from(patches)
      .where(eq(patches.id, patchId));
    expect(shared?.curatedCatalogId).not.toBeNull();
    expect(shared).toMatchObject({ title: `Contoso Curated ${curated}`, vendor: 'Contoso' });
    const bList = (await listAll(b.client)).find((p) => p.id === patchId);
    expect(bList?.title).toBe(`Contoso Curated ${curated}`);
  });

  it('the migration gives a curated row its catalog title and vendor, whoever reported it first', async () => {
    const app = buildUserApp();
    const a = await tenant(app);
    const unmarked = unique('Contoso.MarkedByMigration');
    const stale = unique('Contoso.MarkedStale');
    const unmarkedKey = `winget:${unmarked}`;
    const staleKey = `winget:${stale}`;
    // Reported before the catalog described either key.
    expect((await reportPending(a.orgId, a.device.agentId, [
      { name: 'Fabrikam Renamed One', externalId: unmarkedKey, source: 'third_party', packageId: unmarkedKey, version: '1.0.0' },
      { name: 'Fabrikam Renamed Two', externalId: staleKey, source: 'third_party', packageId: staleKey, version: '1.0.0' },
    ], 'third_party')).status).toBe(200);
    await seedCatalogEntry(unmarked, null);
    await seedCatalogEntry(stale, null);
    const unmarkedId = await patchIdFor(unmarkedKey);
    const staleId = await patchIdFor(staleKey);
    // As an installed report could leave it: marked curated, first reporter's title and vendor kept.
    const [staleEntry] = await getTestDb()
      .select({ id: thirdPartyPackageCatalog.id })
      .from(thirdPartyPackageCatalog)
      .where(eq(thirdPartyPackageCatalog.packageId, stale));
    await getTestDb()
      .update(patches)
      .set({ curatedCatalogId: staleEntry!.id, title: 'Fabrikam Renamed Two', vendor: 'Fabrikam' })
      .where(eq(patches.id, staleId));

    await replayMigration('2027-02-14-140000-patch-reported-identity-per-device.sql');

    const rows = await getTestDb()
      .select({ id: patches.id, curatedCatalogId: patches.curatedCatalogId, title: patches.title, vendor: patches.vendor })
      .from(patches)
      .where(inArray(patches.id, [unmarkedId, staleId]));
    const byId = new Map(rows.map((row) => [row.id, row]));
    expect(byId.get(unmarkedId)?.curatedCatalogId).not.toBeNull();
    expect(byId.get(unmarkedId)).toMatchObject({ title: `Contoso Curated ${unmarked}`, vendor: 'Contoso' });
    expect(byId.get(staleId)).toMatchObject({ curatedCatalogId: staleEntry!.id, title: `Contoso Curated ${stale}`, vendor: 'Contoso' });
  });
});
