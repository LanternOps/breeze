/**
 * A device that never sent a patch scan is not "fully patched": the compliance
 * summary and the exported report count it apart. Real Postgres, RLS enforced.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { withSystemDbAccessContext } from '../../db';
import { devicePatches, patches } from '../../db/schema';
import { generateComplianceSummary } from '../../jobs/patchComplianceReportWorker';
import { authMiddleware } from '../../middleware/auth';
import { patchRoutes } from '../../routes/patches';
import { createDevice, createIntegrationTestClient, type IntegrationTestClient } from './db-utils';
import { getTestDb } from './setup';

describe('patch compliance and devices that were never scanned', () => {
  let client: IntegrationTestClient;
  let orgId: string;
  const app = new Hono().use('*', authMiddleware).route('/patches', patchRoutes);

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

  it('has no percentage when no device was scanned', async () => {
    await device();
    await device();
    expect(await read()).toMatchObject({
      totalDevices: 2, compliantDevices: 0, notScannedDevices: 2, devicePercent: null, compliancePercent: null,
    });
    expect(await report()).toMatchObject({ scannedDevices: 0, notScannedDevices: 2, compliancePercent: null });
  });
});
