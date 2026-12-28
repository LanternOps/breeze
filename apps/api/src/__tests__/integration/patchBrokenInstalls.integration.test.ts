/**
 * Broken-install records (#14129, plan W2a Task 5, spec §7.4) against real PostgreSQL, as
 * `breeze_app` in the device's org context. Outcomes are stored through the real ingestion, so every
 * record names a real outcome row.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { db, withDbAccessContext, type DbAccessContext } from '../../db';
import { deviceBrokenInstalls, deviceCommands, devicePatches, devices, patches, thirdPartyPackageCatalog } from '../../db/schema';
import { replayMigration } from './replayMigration';
import { ingestPatchOutcomes } from '../../services/patchOutcomes/ingest';
import {
  applyOutcomesToBrokenInstalls,
  dismissBrokenInstall,
  findUnfinishedAppCommand,
  listBrokenInstallsForDevice,
  loadBrokenInstallForDevice,
} from '../../services/patchOutcomes/brokenInstalls';
import { createDevice, createOrganization, createPartner, createSite, createUser } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const HOUR = 60 * 60 * 1000;

const orgContext = (orgId: string): DbAccessContext => ({
  scope: 'organization', orgId, accessibleOrgIds: [orgId], accessiblePartnerIds: [], userId: null,
});

async function seed() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const device = await createDevice({ orgId: org.id, siteId: site.id });
  return { orgId: org.id, deviceId: device.id, partnerId: partner.id };
}

const zoom = { id: randomUUID(), source: 'third_party', externalId: 'winget:Zoom.Zoom', title: 'Zoom' };

function installResult(outcome: string, restore?: 'restored' | 'failed') {
  return {
    success: true, outcomeVerification: 1,
    results: [{
      id: zoom.id, externalId: zoom.externalId, status: 'installed', provider: 'winget', outcome,
      fromVersion: '6.3.9', expectedVersion: '6.4.1', actedVersion: '6.4.1', toVersion: outcome === 'missing' ? '' : '6.4.1',
      timedOut: false,
      ...(restore ? { restore: { attempted: true, version: '6.3.9', result: restore } } : {}),
    }],
  };
}

const verifyResult = (state: 'present' | 'absent' | 'unknown') => ({
  outcomeVerification: 1,
  results: [{ provider: 'winget', packageId: 'Zoom.Zoom', state, installedVersion: state === 'present' ? '6.4.1' : '', availableVersion: '' }],
});

const repairResult = (outcome: 'updated' | 'missing') => ({
  outcomeVerification: 1,
  results: [{ provider: 'winget', packageId: 'Zoom.Zoom', status: 'installed', outcome, actedVersion: '6.3.9', toVersion: '6.3.9' }],
});

const PAYLOADS = {
  install_patches: { outcomeVerification: 1, patches: [zoom] },
  verify_packages: { outcomeVerification: 1, packages: [{ provider: 'winget', packageId: 'Zoom.Zoom' }] },
  repair_package: { outcomeVerification: 1, provider: 'winget', packageId: 'Zoom.Zoom' },
};

/** Store one result through ingestion and apply it, as the result handlers do. */
async function report(ctx: { orgId: string; deviceId: string }, type: keyof typeof PAYLOADS, summary: unknown) {
  const [command] = await getTestDb().insert(deviceCommands)
    .values({ deviceId: ctx.deviceId, type, payload: PAYLOADS[type], status: 'sent' }).returning();
  return withDbAccessContext(orgContext(ctx.orgId), async () => {
    const stored = await ingestPatchOutcomes({ command: command!, orgId: ctx.orgId, deviceId: ctx.deviceId, stdout: JSON.stringify(summary), executor: db });
    return applyOutcomesToBrokenInstalls(stored, ctx, db);
  });
}

const records = (deviceId: string) =>
  getTestDb().select().from(deviceBrokenInstalls).where(eq(deviceBrokenInstalls.deviceId, deviceId));

describe('broken installs (#14129 W2a Task 5)', () => {
  runDb('install missing with a failed restore opens a record, next verify in an hour', async () => {
    const ctx = await seed();
    const before = Date.now();
    const changes = await report(ctx, 'install_patches', installResult('missing', 'failed'));
    expect(changes).toMatchObject([{ change: 'opened', fromVersion: '6.3.9', failedVersion: '6.4.1', key: { packageId: 'Zoom.Zoom' } }]);
    const [record] = await records(ctx.deviceId);
    expect(record).toMatchObject({ status: 'open', restoreResult: 'failed', fromVersion: '6.3.9', failedVersion: '6.4.1', closedAt: null });
    expect(record!.nextVerifyAt!.getTime()).toBeGreaterThanOrEqual(before + HOUR - 5_000);
    expect(record!.nextVerifyAt!.getTime()).toBeLessThanOrEqual(Date.now() + HOUR + 5_000);
  });

  runDb('install missing with no restore opens a record marked not_attempted', async () => {
    const ctx = await seed();
    await report(ctx, 'install_patches', installResult('missing'));
    expect(await records(ctx.deviceId)).toMatchObject([{ status: 'open', restoreResult: 'not_attempted' }]);
  });

  runDb('install missing with a successful restore inserts a record already closed as restored', async () => {
    const ctx = await seed();
    const changes = await report(ctx, 'install_patches', installResult('missing', 'restored'));
    expect(changes.map((c) => c.change)).toEqual(['opened_restored']);
    const [record] = await records(ctx.deviceId);
    expect(record).toMatchObject({ status: 'restored', restoreResult: 'restored' });
    expect(record!.closedAt).toBeInstanceOf(Date);
  });

  runDb('opens one record for two missing rows (two commands, same package)', async () => {
    const ctx = await seed();
    expect((await report(ctx, 'install_patches', installResult('missing'))).map((c) => c.change)).toEqual(['opened']);
    expect(await report(ctx, 'install_patches', installResult('missing'))).toEqual([]);
    expect(await records(ctx.deviceId)).toHaveLength(1);
  });

  runDb('a verify missing does not open a record; unverified never opens one', async () => {
    const ctx = await seed();
    expect(await report(ctx, 'verify_packages', verifyResult('absent'))).toEqual([]);
    expect(await report(ctx, 'install_patches', installResult('unverified'))).toEqual([]);
    expect(await report(ctx, 'repair_package', repairResult('missing'))).toEqual([]);
    expect(await records(ctx.deviceId)).toHaveLength(0);
  });

  runDb('a verify that finds the package present closes the open record as recovered', async () => {
    const ctx = await seed();
    await report(ctx, 'install_patches', installResult('missing'));
    expect(await report(ctx, 'verify_packages', verifyResult('unknown'))).toEqual([]);
    expect((await records(ctx.deviceId))[0]!.lastVerifiedAt).toBeInstanceOf(Date);
    const changes = await report(ctx, 'verify_packages', verifyResult('present'));
    expect(changes.map((c) => c.change)).toEqual(['recovered']);
    expect(await records(ctx.deviceId)).toMatchObject([{ status: 'recovered' }]);
  });

  runDb('a repair that finds the package present closes the open record as recovered', async () => {
    const ctx = await seed();
    await report(ctx, 'install_patches', installResult('missing'));
    expect((await report(ctx, 'repair_package', repairResult('updated'))).map((c) => c.change)).toEqual(['recovered']);
    expect(await records(ctx.deviceId)).toMatchObject([{ status: 'recovered' }]);
  });

  runDb('dismiss sets closed_by; a dismissed record is not reopened by a later verify missing', async () => {
    const ctx = await seed();
    const user = await createUser({ partnerId: ctx.partnerId, orgId: ctx.orgId });
    await report(ctx, 'install_patches', installResult('missing'));
    const [record] = await records(ctx.deviceId);
    const dismissed = await withDbAccessContext(orgContext(ctx.orgId), () => dismissBrokenInstall(record!.id, ctx.deviceId, user.id));
    expect(dismissed).toBe(true);
    expect(await withDbAccessContext(orgContext(ctx.orgId), () => dismissBrokenInstall(record!.id, ctx.deviceId, user.id))).toBe(false);
    await report(ctx, 'verify_packages', verifyResult('absent'));
    expect(await records(ctx.deviceId)).toMatchObject([{ status: 'dismissed', closedBy: user.id }]);
  });

  runDb('every read and the dismiss are scoped to the device the caller named', async () => {
    const ctx = await seed();
    const user = await createUser({ partnerId: ctx.partnerId, orgId: ctx.orgId });
    const site = await createSite({ orgId: ctx.orgId });
    const other = await createDevice({ orgId: ctx.orgId, siteId: site.id });
    await report(ctx, 'install_patches', installResult('missing'));
    const [record] = await records(ctx.deviceId);
    const asOrg = <T>(fn: () => Promise<T>) => withDbAccessContext(orgContext(ctx.orgId), fn);

    expect(await asOrg(() => loadBrokenInstallForDevice(record!.id, other.id))).toBeNull();
    expect(await asOrg(() => listBrokenInstallsForDevice(other.id))).toEqual([]);
    expect(await asOrg(() => dismissBrokenInstall(record!.id, other.id, user.id))).toBe(false);
    expect(await records(ctx.deviceId)).toMatchObject([{ status: 'open' }]);

    expect(await asOrg(() => loadBrokenInstallForDevice(record!.id, ctx.deviceId))).toMatchObject({ id: record!.id });
  });

  runDb('finds the unfinished repair or check of the app on the device, and nothing else', async () => {
    const ctx = await seed();
    const [site] = await getTestDb().select({ id: devices.siteId }).from(devices).where(eq(devices.id, ctx.deviceId));
    const other = await createDevice({ orgId: ctx.orgId, siteId: site!.id! });
    const queue = async (deviceId: string, type: string, payload: Record<string, unknown> | null, status = 'pending') =>
      (await getTestDb().insert(deviceCommands).values({ deviceId, type, payload, status }).returning({ id: deviceCommands.id }))[0]!.id;
    const find = (action: 'repair' | 'recheck') => withDbAccessContext(orgContext(ctx.orgId), () =>
      findUnfinishedAppCommand(ctx.deviceId, { provider: 'winget', packageId: 'Zoom.Zoom' }, action));

    // Another device, another app, a finished one, another kind of command, a payload that names no app.
    await queue(other.id, 'repair_package', PAYLOADS.repair_package);
    await queue(ctx.deviceId, 'repair_package', { provider: 'winget', packageId: 'Git.Git' });
    for (const status of ['completed', 'failed', 'timeout', 'cancelled']) await queue(ctx.deviceId, 'repair_package', PAYLOADS.repair_package, status);
    await queue(ctx.deviceId, 'install_patches', PAYLOADS.install_patches);
    await queue(ctx.deviceId, 'verify_packages', { packages: 'none' });
    await queue(ctx.deviceId, 'verify_packages', null);
    expect(await find('repair')).toBeNull();
    expect(await find('recheck')).toBeNull();

    // A check does not hold back a repair; it does hold back a second check.
    const verify = await queue(ctx.deviceId, 'verify_packages', {
      packages: [{ provider: 'winget', packageId: 'Git.Git' }, { provider: 'winget', packageId: 'zoom.zoom' }],
    }, 'sent');
    expect(await find('repair')).toBeNull();
    expect(await find('recheck')).toBe(verify);
    await getTestDb().update(deviceCommands).set({ status: 'completed' }).where(eq(deviceCommands.id, verify));

    // A repair reads the app again at its end, so it holds back both.
    const repair = await queue(ctx.deviceId, 'repair_package', PAYLOADS.repair_package);
    expect(await find('repair')).toBe(repair);
    expect(await find('recheck')).toBe(repair);
  });

  runDb('the list shows open records and ones closed in the last 7 days', async () => {
    const ctx = await seed();
    await report(ctx, 'install_patches', installResult('missing'));
    const [open] = await records(ctx.deviceId);
    const outcomeId = open!.openedOutcomeId;
    const closed = (daysAgo: number, packageId: string) => getTestDb().insert(deviceBrokenInstalls).values({
      orgId: ctx.orgId, deviceId: ctx.deviceId, source: 'winget', packageId, status: 'recovered',
      openedOutcomeId: outcomeId, restoreResult: 'failed',
      openedAt: new Date(Date.now() - (daysAgo + 1) * 24 * HOUR), closedAt: new Date(Date.now() - daysAgo * 24 * HOUR),
    });
    await closed(2, 'Recent.App');
    await closed(9, 'Old.App');
    const listed = await withDbAccessContext(orgContext(ctx.orgId), () => listBrokenInstallsForDevice(ctx.deviceId));
    expect(listed.map((r) => r.packageId).sort()).toEqual(['Recent.App', 'Zoom.Zoom']);
  });
});

// ---------------------------------------------------------------------------
// #14618 item 3: the record keeps the app's name from when it opened, because
// the device's patch row (and its reported title) is pruned about 7 days after
// the app goes missing, while the record can stay open far longer.
// ---------------------------------------------------------------------------

const DISPLAY_NAME_MIGRATION = '2027-02-28-200000-broken-install-display-name.sql';

/** A package id no seeded catalog row names. */
const freshPackage = () => `Acme.T${randomUUID().replace(/-/g, '').slice(0, 10)}`;

/** One install of `packageId` (as patch `patchId`) reported missing, stored and applied as the result handlers do. */
async function reportMissing(ctx: { orgId: string; deviceId: string }, packageId: string, patchId: string) {
  const patch = { id: patchId, source: 'third_party', externalId: `winget:${packageId}`, title: packageId };
  const [command] = await getTestDb().insert(deviceCommands).values({
    deviceId: ctx.deviceId, type: 'install_patches', payload: { outcomeVerification: 1, patches: [patch] }, status: 'sent',
  }).returning();
  const summary = {
    success: true, outcomeVerification: 1,
    results: [{
      id: patchId, externalId: patch.externalId, status: 'installed', provider: 'winget', outcome: 'missing',
      fromVersion: '1.0', expectedVersion: '2.0', actedVersion: '2.0', toVersion: '', timedOut: false,
    }],
  };
  return withDbAccessContext(orgContext(ctx.orgId), async () => {
    const stored = await ingestPatchOutcomes({ command: command!, orgId: ctx.orgId, deviceId: ctx.deviceId, stdout: JSON.stringify(summary), executor: db });
    return applyOutcomesToBrokenInstalls(stored, ctx, db);
  });
}

/** A global patch row; its `title` is the first device's report, possibly another tenant's. */
async function sharedPatch(packageId: string, title: string, curatedCatalogId: string | null = null): Promise<string> {
  const [row] = await getTestDb().insert(patches).values({
    source: 'third_party', externalId: `winget:${packageId}`, title, curatedCatalogId,
  }).returning({ id: patches.id });
  return row!.id;
}

async function catalogEntry(packageId: string, friendlyName: string): Promise<string> {
  const [row] = await getTestDb().insert(thirdPartyPackageCatalog).values({
    source: 'third_party', packageId, vendor: 'Acme', friendlyName,
  }).returning({ id: thirdPartyPackageCatalog.id });
  return row!.id;
}

/** The device's own patch row, as its last scan reported it. */
const ownPatchRow = (
  ctx: { orgId: string; deviceId: string },
  patchId: string,
  reported: { title?: string | null; packageId?: string | null },
) => getTestDb().insert(devicePatches).values({
  deviceId: ctx.deviceId, orgId: ctx.orgId, patchId, status: 'missing',
  reportedTitle: reported.title ?? null, reportedPackageId: reported.packageId ?? null,
});

const displayNameOf = async (deviceId: string) => (await records(deviceId)).map((r) => r.displayName);

describe('broken install display name (#14618 item 3)', () => {
  runDb('takes the curated catalog name for the package', async () => {
    const ctx = await seed();
    const pkg = freshPackage();
    await catalogEntry(pkg, 'Acme Curated');
    await reportMissing(ctx, pkg, randomUUID());
    expect(await displayNameOf(ctx.deviceId)).toEqual(['Acme Curated']);
  });

  runDb('takes the catalog entry the patch is curated by, before a catalog match on the package id', async () => {
    const ctx = await seed();
    const pkg = freshPackage();
    const curated = await catalogEntry(`${pkg}.Curated`, 'Acme Via Patch');
    await catalogEntry(pkg, 'Acme By Package');
    const patchId = await sharedPatch(pkg, 'Shared title', curated);
    await reportMissing(ctx, pkg, patchId);
    expect(await displayNameOf(ctx.deviceId)).toEqual(['Acme Via Patch']);
  });

  runDb('otherwise takes the device\'s own reported title for the patch', async () => {
    const ctx = await seed();
    const pkg = freshPackage();
    const patchId = await sharedPatch(pkg, 'Shared title');
    await ownPatchRow(ctx, patchId, { title: 'Acme Tool' });
    await reportMissing(ctx, pkg, patchId);
    expect(await displayNameOf(ctx.deviceId)).toEqual(['Acme Tool']);
  });

  runDb('falls back to the device\'s own row for the package when the outcome names another patch', async () => {
    const ctx = await seed();
    const pkg = freshPackage();
    const scanned = await sharedPatch(pkg, 'Shared title');
    // As the agent reports it: provider-prefixed (formatPatchID), and in another case than the record.
    await ownPatchRow(ctx, scanned, { title: 'Acme Tool From Scan', packageId: `winget:${pkg.toLowerCase()}` });
    await reportMissing(ctx, pkg, randomUUID());
    expect(await displayNameOf(ctx.deviceId)).toEqual(['Acme Tool From Scan']);
  });

  runDb('never takes another tenant\'s title: not the shared patch title, not another org\'s report', async () => {
    const ctx = await seed();
    const other = await seed();
    const pkg = freshPackage();
    const patchId = await sharedPatch(pkg, 'Title From Another Tenant');
    await ownPatchRow(other, patchId, { title: 'Other Org Name', packageId: `winget:${pkg}` });
    // This device has a row for the patch, but its scan reported no title.
    await ownPatchRow(ctx, patchId, { title: null });
    await reportMissing(ctx, pkg, patchId);
    expect(await displayNameOf(ctx.deviceId)).toEqual([null]);

    const listed = await withDbAccessContext(orgContext(ctx.orgId), () => listBrokenInstallsForDevice(ctx.deviceId));
    expect(listed).toMatchObject([{ packageId: pkg, displayName: null }]);
  });

  runDb('a blank reported title does not count as a name', async () => {
    const ctx = await seed();
    const pkg = freshPackage();
    const patchId = await sharedPatch(pkg, 'Shared title');
    await ownPatchRow(ctx, patchId, { title: '   ' });
    await reportMissing(ctx, pkg, patchId);
    expect(await displayNameOf(ctx.deviceId)).toEqual([null]);
  });

  runDb('keeps the name after the device\'s patch row is pruned', async () => {
    const ctx = await seed();
    const pkg = freshPackage();
    const patchId = await sharedPatch(pkg, 'Shared title');
    await ownPatchRow(ctx, patchId, { title: 'Acme Tool' });
    await reportMissing(ctx, pkg, patchId);
    await getTestDb().delete(devicePatches).where(eq(devicePatches.deviceId, ctx.deviceId));
    const listed = await withDbAccessContext(orgContext(ctx.orgId), () => listBrokenInstallsForDevice(ctx.deviceId));
    expect(listed).toMatchObject([{ packageId: pkg, displayName: 'Acme Tool' }]);
  });

  runDb('the migration names records opened before it, by the same rules, and is safe to re-run', async () => {
    const ctx = await seed();
    const pkg = freshPackage();
    const patchId = await sharedPatch(pkg, 'Title From Another Tenant');
    await ownPatchRow(ctx, patchId, { title: 'Acme Tool' });
    await reportMissing(ctx, pkg, patchId);
    // A record from before the column: no name.
    await getTestDb().update(deviceBrokenInstalls).set({ displayName: null }).where(eq(deviceBrokenInstalls.deviceId, ctx.deviceId));

    await replayMigration(DISPLAY_NAME_MIGRATION);
    expect(await displayNameOf(ctx.deviceId)).toEqual(['Acme Tool']);
    await replayMigration(DISPLAY_NAME_MIGRATION);
    expect(await displayNameOf(ctx.deviceId)).toEqual(['Acme Tool']);
  });

  runDb('the migration matches the device\'s provider-prefixed package id, as the agent reports it', async () => {
    const ctx = await seed();
    const pkg = freshPackage();
    // The device's row is for another patch, so only the package-id step can name the record.
    const scanned = await sharedPatch(pkg, 'Shared title');
    await ownPatchRow(ctx, scanned, { title: 'Acme Tool From Scan', packageId: `winget:${pkg}` });
    await reportMissing(ctx, pkg, randomUUID());
    await getTestDb().update(deviceBrokenInstalls).set({ displayName: null }).where(eq(deviceBrokenInstalls.deviceId, ctx.deviceId));

    await replayMigration(DISPLAY_NAME_MIGRATION);
    expect(await displayNameOf(ctx.deviceId)).toEqual(['Acme Tool From Scan']);
  });
});
