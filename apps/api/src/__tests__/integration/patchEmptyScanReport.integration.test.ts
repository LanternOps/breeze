/**
 * A patch scan that found nothing is reported and stored. Real Postgres, RLS
 * enforced, through the real agent route and the real pages' routes.
 *
 * An up to date Linux device has no `device_patches` row to prove that it was
 * scanned. Its empty full report sets `devices.last_patch_scan_at`, and marks
 * the pending rows it no longer lists as missing.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { withSystemDbAccessContext } from '../../db';
import { deviceCommands, devicePatches, devices, patches } from '../../db/schema';
import { authMiddleware } from '../../middleware/auth';
import { patchesRoutes as agentPatchesRoutes } from '../../routes/agents/patches';
import { NewCatalogRowAllowance } from '../../routes/agents/patchCatalogAllowance';
import { deviceRoutes } from '../../routes/devices';
import { patchRoutes } from '../../routes/patches';
import { runInstallIncarnationBoundary } from '../../services/deviceInstallBoundary';
import * as enrichment from '../../services/thirdPartyEnrichment';
import {
  createDevice,
  createIntegrationTestClient,
  createOrganization,
  createSite,
  type IntegrationTestClient,
} from './db-utils';
import { getTestDb } from './setup';

type Source = (typeof patches.$inferInsert)['source'];
interface TestDevice { id: string; agentId: string; orgId: string }

const app = new Hono()
  .use('/patches/*', authMiddleware)
  .route('/patches', patchRoutes)
  .route('/devices', deviceRoutes);

describe('an empty full patch scan report', () => {
  let client: IntegrationTestClient;
  let orgId: string;

  beforeEach(async () => {
    client = await createIntegrationTestClient(app, { scope: 'organization' });
    orgId = client.env.organization.id;
  });

  const linuxDevice = async (org = orgId, siteId = client.env.site.id): Promise<TestDevice> => {
    const { id } = await createDevice({ orgId: org, siteId });
    const [row] = await getTestDb().update(devices)
      .set({ osType: 'linux', osVersion: 'ubuntu 24.04' }).where(eq(devices.id, id))
      .returning({ id: devices.id, agentId: devices.agentId, orgId: devices.orgId });
    return row!;
  };
  const item = (source: Source) => ({ name: 'pkg', source, externalId: `${source}:${randomUUID()}`, version: '2.0' });

  /** One report as `device`'s agent; `target` is the agent id in the path. */
  const report = (device: TestDevice, body: Record<string, unknown>, path = 'patches/pending', target = device.agentId) => {
    const agentApp = new Hono().use('*', async (c, next) => {
      c.set('agent', { deviceId: device.id, orgId: device.orgId, agentId: device.agentId, partnerId: null, role: 'agent' } as never);
      await next();
    }).route('/agents', agentPatchesRoutes);
    return agentApp.request(`/agents/${target}/${path}`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
  };
  const stored = async (device: TestDevice, body: Record<string, unknown>, path?: string) => {
    const res = await report(device, body, path);
    expect(res.status, await res.clone().text()).toBe(200);
  };
  const lastScan = async (device: TestDevice): Promise<Date | null> => {
    const [row] = await getTestDb().select({ at: devices.lastPatchScanAt }).from(devices).where(eq(devices.id, device.id));
    return row!.at;
  };
  const statusOf = async (device: TestDevice, externalId: string) => {
    const [row] = await getTestDb().select({ status: devicePatches.status }).from(devicePatches)
      .innerJoin(patches, eq(patches.id, devicePatches.patchId))
      .where(and(eq(devicePatches.deviceId, device.id), eq(patches.externalId, externalId)));
    return row?.status;
  };
  const compliance = async (qs = '') => {
    const res = await client.get(`/patches/compliance?orgId=${orgId}${qs}`);
    expect(res.status).toBe(200);
    return (await res.json()).data;
  };
  const listRow = async (device: TestDevice, conditions?: unknown[]) => {
    const res = await client.post('/devices/query', {
      scope: { orgIds: [orgId] }, class: 'agent', page: 1, pageSize: 50, include: [{ name: 'patch', args: {} }],
      ...(conditions ? { filter: { operator: 'AND', conditions } } : {}),
    });
    expect(res.status, await res.clone().text()).toBe(200);
    const rows = (await res.json()).data as Array<{ id: string; projections: { patch: Record<string, unknown> } }>;
    return rows.find((row) => row.id === device.id)?.projections.patch;
  };
  const devicePage = async (device: TestDevice) => {
    const res = await client.get(`/devices/${device.id}/patches`);
    expect(res.status).toBe(200);
    return (await res.json()).data;
  };

  it('marks the old pending rows of the covered sources as missing and leaves the other sources alone', async () => {
    const device = await linuxDevice();
    const linux = item('linux');
    const other = item('third_party');
    await stored(device, { full: true, coveredSources: ['linux', 'third_party'], patches: [linux, other] });
    expect(await statusOf(device, linux.externalId)).toBe('pending');

    // The updates were installed outside Breeze. Until a report arrives the rows stay.
    expect(await compliance()).toMatchObject({ compliantDevices: 0, devicePercent: 0 });

    await stored(device, { full: true, coveredSources: ['linux'], patches: [] });
    expect(await statusOf(device, linux.externalId)).toBe('missing');
    expect(await statusOf(device, other.externalId)).toBe('pending');
  });

  it('makes a device without any patch row read 100 % on the compliance page, in the device list and on the device page', async () => {
    const device = await linuxDevice();
    const never = await linuxDevice();
    expect(await compliance()).toMatchObject({ notScannedDevices: 2, devicePercent: null });
    expect(await listRow(device)).toMatchObject({ compliant: null, lastScannedAt: null });
    expect(await devicePage(device)).toMatchObject({ compliancePercent: null, lastPatchScanAt: null, lastPatchScanStatus: null });

    await stored(device, { full: true, coveredSources: ['linux'], patches: [] });

    const at = (await lastScan(device))!.toISOString();
    const page = await compliance();
    expect(page).toMatchObject({ totalDevices: 2, compliantDevices: 1, notScannedDevices: 1, devicePercent: 100 });
    expect(page.devices.find((d: { id: string }) => d.id === device.id)).toMatchObject({ compliant: true, lastScannedAt: at });
    expect((await compliance('&status=not-scanned')).devices.map((d: { id: string }) => d.id)).toEqual([never.id]);
    expect(await listRow(device)).toMatchObject({ pending: 0, compliant: true, lastScannedAt: at, lastActivity: at });
    expect(await listRow(never)).toMatchObject({ compliant: null, lastScannedAt: null });
    expect(await devicePage(device)).toMatchObject({ compliancePercent: 100, lastPatchScanAt: at, lastPatchScanStatus: 'completed' });

    // The list's filters say the same as its column, for both devices.
    for (const [condition, scanned] of [
      [{ field: 'patch.compliant', operator: 'equals', value: true }, true],
      [{ field: 'patch.compliant', operator: 'isNull' }, false],
      [{ field: 'patch.lastScannedAt', operator: 'isNotNull' }, true],
      [{ field: 'patch.lastScannedAt', operator: 'isNull' }, false],
      [{ field: 'patch.lastScannedAt', operator: 'withinLast', value: { amount: 1, unit: 'hours' } }, true],
      [{ field: 'patch.lastActivity', operator: 'before', value: '2201-01-01T00:00:00Z' }, true],
    ] as const) {
      const name = JSON.stringify(condition);
      expect((await listRow(device, [condition])) !== undefined, name).toBe(scanned);
      expect((await listRow(never, [condition])) !== undefined, `${name}, never scanned`)
        .toBe(!scanned && condition.operator === 'isNull');
    }
  });

  it('shows the newest true scan time, and the outcome that belongs to it', async () => {
    const device = await linuxDevice();
    await stored(device, { full: true, coveredSources: ['linux'], patches: [item('linux')] });
    const at = (await lastScan(device))!;
    const command = (status: 'failed', completedAt: Date) => getTestDb().insert(deviceCommands).values({
      deviceId: device.id, type: 'patch_scan', payload: { source: null }, status, submittedOrgId: orgId, completedAt,
    });
    // An older failed scan does not hide the newer report, and a newer one is shown.
    await command('failed', new Date(at.getTime() - 3_600_000));
    expect(await devicePage(device)).toMatchObject({ lastPatchScanAt: at.toISOString(), lastPatchScanStatus: 'completed' });
    const later = new Date(at.getTime() + 3_600_000);
    await command('failed', later);
    expect(await devicePage(device)).toMatchObject({ lastPatchScanAt: later.toISOString(), lastPatchScanStatus: 'failed' });

    // The fleet pages: a patch row checked after the last full report is newer.
    await getTestDb().update(devicePatches).set({ lastCheckedAt: later }).where(eq(devicePatches.deviceId, device.id));
    expect(await listRow(device)).toMatchObject({ lastScannedAt: later.toISOString() });
    await getTestDb().update(devicePatches).set({ lastCheckedAt: new Date(at.getTime() - 3_600_000) }).where(eq(devicePatches.deviceId, device.id));
    expect(await listRow(device)).toMatchObject({ lastScannedAt: at.toISOString() });
    const [row] = (await compliance()).devices;
    expect(new Date(row.lastScannedAt).toISOString()).toBe(at.toISOString());
  });

  it('sets the time only for a full scan that looked at the updates of the system itself and whose rows were all accepted', async () => {
    const device = await linuxDevice();
    const refused = { ...item('linux'), externalId: 'x\u0000y' };
    for (const [name, body, path] of [
      ['one source', { source: 'linux', patches: [] }],
      ['one source, marked full', { source: 'linux', full: true, coveredSources: ['linux'], patches: [] }],
      ['no covered source', { full: true, coveredSources: [], patches: [] }],
      ['not the source of the operating system itself', { full: true, coveredSources: ['third_party'], patches: [] }],
      ['full without coverage (older agent)', { full: true, patches: [] }],
      ['not full', { coveredSources: ['linux'], patches: [] }],
      ['a refused row', { full: true, coveredSources: ['linux'], patches: [refused] }],
      ['the installed list', { full: true, coveredSources: ['third_party'], installed: [] }, 'patches/installed'],
      ['the combined route of older agents', { patches: [], installed: [] }, 'patches'],
    ] as Array<[string, Record<string, unknown>, string?]>) {
      await stored(device, body, path);
      expect(await lastScan(device), name).toBeNull();
    }
    const before = Date.now();
    await stored(device, { full: true, coveredSources: ['linux'], patches: [item('linux')] });
    expect((await lastScan(device))!.getTime()).toBeGreaterThanOrEqual(before);
  });

  it('does not set the time when an update was found but deferred, so the device does not read as compliant', async () => {
    const device = await linuxDevice();
    const body = { full: true, coveredSources: ['linux'], patches: [item('linux')] };
    const admit = vi.spyOn(NewCatalogRowAllowance.prototype, 'admit').mockResolvedValue(new Set());
    try {
      const res = await report(device, body);
      expect(await res.json()).toMatchObject({ pending: 0, deferred: 1 });
    } finally {
      admit.mockRestore();
    }
    expect(await lastScan(device)).toBeNull();
    expect(await devicePage(device)).toMatchObject({ compliancePercent: null });

    // The next scan stores it.
    await stored(device, body);
    expect(await lastScan(device)).not.toBeNull();
    expect(await devicePage(device)).toMatchObject({ compliancePercent: 0 });
  });

  it('does not hold the device row while the rows are stored, so a heartbeat does not wait for a long report', async () => {
    const device = await linuxDevice();
    const lockedAt: string[] = [];
    const probe = async (at: string) => {
      const [row] = await getTestDb().execute(sql`SELECT 1 FROM ${devices} WHERE id = ${device.id} FOR NO KEY UPDATE SKIP LOCKED`);
      if (!row) lockedAt.push(at);
    };
    // Called once for each row, while the report is being written.
    const original = enrichment.enrichFromCatalog;
    let calls = 0;
    const enrich = vi.spyOn(enrichment, 'enrichFromCatalog')
      .mockImplementation(async (input) => { await probe(`row ${++calls}`); return original(input); });
    try {
      await stored(device, { full: true, coveredSources: ['linux'], patches: [item('linux'), item('linux'), item('linux')] });
    } finally {
      enrich.mockRestore();
    }
    expect(calls).toBe(3);
    expect(lockedAt).toEqual([]);
    expect(await lastScan(device)).not.toBeNull();
  });

  it('changes nothing for a device of another organization', async () => {
    const elsewhere = await createOrganization({ partnerId: client.env.partner.id });
    const site = await createSite({ orgId: elsewhere!.id });
    const mine = await linuxDevice();
    const theirs = await linuxDevice(elsewhere!.id, site!.id);
    const pending = item('linux');
    await stored(theirs, { full: false, patches: [pending] });

    const res = await report(mine, { full: true, coveredSources: ['linux'], patches: [] }, 'patches/pending', theirs.agentId);
    expect(res.status).toBe(404);
    expect(await lastScan(theirs)).toBeNull();
    expect(await lastScan(mine)).toBeNull();
    expect(await statusOf(theirs, pending.externalId)).toBe('pending');
  });

  it('is forgotten with the patch rows when a new install takes over the device row', async () => {
    const device = await linuxDevice();
    await stored(device, { full: true, coveredSources: ['linux'], patches: [item('linux')] });
    expect(await lastScan(device)).not.toBeNull();
    const [{ incarnation }] = await getTestDb().select({ incarnation: devices.installIncarnation })
      .from(devices).where(eq(devices.id, device.id)) as [{ incarnation: number }];
    await withSystemDbAccessContext(() =>
      runInstallIncarnationBoundary({ deviceId: device.id, expectedIncarnation: incarnation, actorUserId: null }));
    expect(await lastScan(device)).toBeNull();
    expect(await devicePage(device)).toMatchObject({ compliancePercent: null });
  });
});
