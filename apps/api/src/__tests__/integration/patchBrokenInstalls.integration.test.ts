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
import { deviceBrokenInstalls, deviceCommands } from '../../db/schema';
import { ingestPatchOutcomes } from '../../services/patchOutcomes/ingest';
import {
  applyOutcomesToBrokenInstalls,
  dismissBrokenInstall,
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
