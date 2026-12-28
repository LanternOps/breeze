/**
 * A device that never sent a patch scan is not "fully patched": the compliance
 * summary and the exported report count it apart. Real Postgres, RLS enforced.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { withSystemDbAccessContext } from '../../db';
import { deviceCommands, devicePatches, devices, patches } from '../../db/schema';
import { generateComplianceSummary } from '../../jobs/patchComplianceReportWorker';
import { authMiddleware } from '../../middleware/auth';
import { patchesRoutes as devicePatchesRoutes } from '../../routes/devices/patches';
import { patchRoutes } from '../../routes/patches';
import { createDevice, createIntegrationTestClient, createOrganization, type IntegrationTestClient } from './db-utils';
import { getTestDb } from './setup';

describe('patch compliance and devices that were never scanned', () => {
  let client: IntegrationTestClient;
  let orgId: string;
  const app = new Hono().use('*', authMiddleware).route('/patches', patchRoutes)
    .route('/devices', devicePatchesRoutes);

  beforeEach(async () => {
    client = await createIntegrationTestClient(app, { scope: 'organization' });
    orgId = client.env.organization.id;
  });

  const device = async (status?: 'pending' | 'installed') => {
    const { id } = await createDevice({ orgId, siteId: client.env.site.id });
    if (!status) return id;
    const [patch] = await getTestDb().insert(patches)
      .values({ source: 'linux', externalId: `linux:${randomUUID()}`, title: 'Test patch', severity: 'unknown' }).returning();
    await getTestDb().insert(devicePatches).values({ deviceId: id, orgId, patchId: patch!.id, status, lastCheckedAt: new Date() });
    return id;
  };
  const read = async (qs = '') => {
    const res = await client.get(`/patches/compliance?orgId=${orgId}${qs}`);
    expect(res.status).toBe(200);
    return (await res.json()).data;
  };
  const report = () => withSystemDbAccessContext(() =>
    generateComplianceSummary(orgId, { version: 1, kind: 'unrestricted', orgId }, null, null));

  it('takes the percentage over the scanned devices and counts the others beside it', async () => {
    await device('installed');
    await device('pending');
    const never = await device();
    expect(await read()).toMatchObject({ totalDevices: 3, compliantDevices: 1, notScannedDevices: 1, devicePercent: 50 });
    // A filter chooses patches; it does not make a scanned device unscanned.
    expect(await read('&source=microsoft')).toMatchObject({ compliantDevices: 2, notScannedDevices: 1, devicePercent: 100 });
    expect((await read('&status=not-scanned')).devices.map((d: { id: string }) => d.id)).toEqual([never]);
    expect(await report()).toMatchObject({ scannedDevices: 2, notScannedDevices: 1, compliancePercent: 50 });
  });

  // An up to date Linux device keeps no patch row: its installed packages are not stored.
  it('counts a device whose scan found nothing as scanned, but not one whose scan proves nothing', async () => {
    const clean = '{"installedCount":0,"pendingCount":0,"warning":""}';
    const scanned = async (osVersion: string, scan: Partial<typeof deviceCommands.$inferInsert> = {}, stdout = clean) => {
      const { id } = await createDevice({ orgId, siteId: client.env.site.id });
      await getTestDb().update(devices).set({ osType: 'linux', osVersion }).where(eq(devices.id, id));
      await getTestDb().insert(deviceCommands).values({
        deviceId: id, type: 'patch_scan', payload: { source: null }, status: 'completed',
        submittedOrgId: orgId, completedAt: new Date(), result: { status: 'completed', stdout }, ...scan,
      });
      return id;
    };
    const measured = [await scanned('ubuntu 24.04'), await scanned('almalinux 9.4')].sort();
    const elsewhere = await createOrganization({ partnerId: client.env.partner.id });
    const unmeasured = [
      await scanned('ubuntu 24.04', { status: 'failed' }),
      await scanned('ubuntu 24.04', { status: 'pending', completedAt: null, result: null }),
      // Completed although apt failed: the agent only warns.
      await scanned('ubuntu 24.04', {}, '{"installedCount":0,"pendingCount":0,"warning":"apt scan failed: exit status 100"}'),
      await scanned('ubuntu 24.04', { payload: { source: 'third_party' } }),
      await scanned('ubuntu 24.04', { submittedOrgId: elsewhere!.id }),
      // The agent looks at apt, dnf and yum only.
      await scanned('arch rolling'),
    ].sort();
    expect(await read()).toMatchObject({ totalDevices: 8, compliantDevices: 2, notScannedDevices: 6, devicePercent: 100 });
    const ids = async (status: string) => (await read(`&status=${status}`)).devices.map((d: { id: string }) => d.id).sort();
    expect(await ids('compliant')).toEqual(measured);
    expect(await ids('not-scanned')).toEqual(unmeasured);
    expect(await report()).toMatchObject({ scannedDevices: 2, notScannedDevices: 6 });
    const percentOfDevice = async (id: string) => (await (await client.get(`/devices/${id}/patches`)).json()).data.compliancePercent;
    for (const id of measured) expect(await percentOfDevice(id)).toBe(100);
    for (const id of unmeasured) expect(await percentOfDevice(id)).toBeNull();
  });

  it('has no percentage when no device was scanned', async () => {
    await device();
    await device();
    expect(await read()).toMatchObject({
      totalDevices: 2, compliantDevices: 0, notScannedDevices: 2, devicePercent: null, compliancePercent: null,
    });
    expect(await report()).toMatchObject({ scannedDevices: 0, notScannedDevices: 2, compliancePercent: null });
  });
});
