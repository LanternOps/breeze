/**
 * An unchanged software report is confirmed on `device_software_inventory_state`
 * and writes no observation and no `software_inventory` row. Everything that
 * could make the stored rows differ from the report takes the full write.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import type { LegacySoftwareInventoryReport, SoftwareInventoryObservationV2 } from '@breeze/shared';
import { db, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import {
  deviceSoftwareInventoryState, deviceVulnerabilities, softwareInventory, softwareInventoryObservations,
  softwareRemovalRuns, softwareRemovalRunTargets, vulnerabilities,
} from '../../db/schema';
import type { AuthContext } from '../../middleware/auth';
import { deviceRoutes } from '../../routes/devices';
import { softwareRoutes } from '../../routes/software';
import { softwareInventoryRoutes } from '../../routes/softwareInventory';
import { executeTool } from '../../services/aiTools';
import { softwareInventoryDevicePage, softwareInventorySummary } from '../../services/portal/softwareInventoryReadModel';
import { ingestSoftwareInventoryReport, SOFTWARE_INVENTORY_FULL_WRITE_INTERVAL_MS } from '../../services/softwareInventoryObservations';
import { correlateOrg } from '../../services/vulnerabilityCorrelation';
import { createDevice, createOrganization, createPartner, createSite, setupTestEnvironment } from './db-utils';
import { listQuery } from './deviceListQuery.fixtures';
import { getTestDb } from './setup';

const START = new Date('2026-08-24T12:00:00.000Z');
const at = (minutes: number) => new Date(START.getTime() + minutes * 60_000);
const ITEMS = [
  { name: 'Example Browser', vendor: 'Example', version: '1.0' },
  { name: 'Example Editor', vendor: 'Example', version: '2.0' },
  { name: 'Example Editor', vendor: 'Example', version: '2.0' },
];

type Device = { id: string; orgId: string; siteId: string; agentVersion: string };

async function seedDevice(orgId?: string): Promise<Device> {
  const org = orgId ?? (await createOrganization({ partnerId: (await createPartner()).id })).id;
  const site = await createSite({ orgId: org });
  const { id } = await createDevice({ orgId: org, siteId: site.id, hostname: `unchanged-${randomUUID().slice(0, 8)}` });
  return { id, orgId: org, siteId: site.id, agentVersion: '1.0.0' };
}

function report(items: SoftwareInventoryObservationV2['items'] = ITEMS, overrides: Partial<SoftwareInventoryObservationV2> = {}): SoftwareInventoryObservationV2 {
  return {
    schemaVersion: 2, observationId: randomUUID(), collectorVersion: '1.0.0', observedAt: START.toISOString(),
    completeness: 'complete', expectedSources: ['a', 'b'], succeededSources: ['a', 'b'], failedSources: [],
    truncated: false, itemCount: items.length, items, ...overrides,
  };
}

const ingest = (device: Device, minutes: number, body: SoftwareInventoryObservationV2 | LegacySoftwareInventoryReport = report()) =>
  ingestSoftwareInventoryReport({ device, report: body, receivedAt: at(minutes) });

const observations = async (device: Device) =>
  (await getTestDb().select({ id: softwareInventoryObservations.id }).from(softwareInventoryObservations)
    .where(eq(softwareInventoryObservations.deviceId, device.id))).length;

const storedRows = (device: Device) => getTestDb().select().from(softwareInventory)
  .where(eq(softwareInventory.deviceId, device.id)).orderBy(softwareInventory.id);

const stateOf = async (device: Device) => (await getTestDb().select().from(deviceSoftwareInventoryState)
  .where(eq(deviceSoftwareInventoryState.deviceId, device.id)))[0]!;

/** The report at `minutes` must be stored in full, with rows that match it. */
async function expectFullWrite(device: Device, minutes: number, body = report()) {
  const before = await observations(device);
  const result = await ingest(device, minutes, body);
  expect(result.acceptedForInventory).toBe(true);
  expect(await observations(device)).toBe(before + 1);
  const rows = await storedRows(device);
  expect(rows.map((row) => `${row.name} ${row.version}`).sort()).toEqual(body.items.map((item) => `${item.name} ${item.version}`).sort());
  expect(new Set(rows.map((row) => row.observationId))).toEqual(new Set([body.observationId]));
  expect(rows.every((row) => row.orgId === device.orgId && row.lastSeen?.getTime() === at(minutes).getTime())).toBe(true);
}

describe('unchanged software inventory report', () => {
  it('stores nothing but the confirmation, whatever the item and source order', async () => {
    const device = await seedDevice();
    const first = await ingest(device, 0);
    const rows = await storedRows(device);

    const reordered = report([...ITEMS].reverse(), { expectedSources: ['b', 'a'], succeededSources: ['b', 'a'], observedAt: at(15).toISOString() });
    expect(await ingest(device, 15, reordered)).toEqual({ ...first, observationId: reordered.observationId });

    expect(await observations(device)).toBe(1);
    expect(await storedRows(device)).toEqual(rows);
    expect(await stateOf(device)).toMatchObject({
      confirmedAt: at(15), latestObservationId: first.observationId, visibleObservationId: first.observationId, visibleItemCount: 3,
    });
  });

  it('does the same for a legacy report', async () => {
    const device = await seedDevice();
    await ingest(device, 0, { software: ITEMS });
    const rows = await storedRows(device);
    expect(await ingest(device, 15, { software: [...ITEMS].reverse() })).toMatchObject({ reasonCode: 'accepted_legacy', visibleItemCount: 3 });
    expect(await observations(device)).toBe(1);
    expect(await storedRows(device)).toEqual(rows);
  });

  it('still advances the last seen time on every screen that shows it', async () => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    const device = await seedDevice(env.organization.id);
    const lastReport = SOFTWARE_INVENTORY_FULL_WRITE_INTERVAL_MS / 60_000 - 60;
    await ingest(device, 0);
    await ingest(device, lastReport);
    expect((await storedRows(device)).every((row) => row.lastSeen?.getTime() === START.getTime())).toBe(true);

    const app = new Hono().route('/devices', deviceRoutes).route('/software-inventory', softwareInventoryRoutes).route('/software', softwareRoutes);
    const http = async (path: string, body?: unknown) => {
      const res = await app.request(path, {
        method: body ? 'POST' : 'GET', body: body ? JSON.stringify(body) : undefined,
        headers: { Authorization: `Bearer ${env.token}`, 'Content-Type': 'application/json' },
      });
      expect(res.status, path).toBe(200);
      return (await res.json() as { data: any[] }).data;
    };
    const args = { page: 1, limit: 50, now: at(lastReport + 1) };
    const context = { scope: 'organization' as const, orgId: device.orgId, accessibleOrgIds: [device.orgId], accessiblePartnerIds: [], userId: null };
    const auth = {
      user: { id: env.user.id }, scope: 'organization', orgId: device.orgId, accessibleOrgIds: [device.orgId],
      orgCondition: (column: any) => eq(column, device.orgId), canAccessOrg: (id: string) => id === device.orgId, canAccessSite: () => true,
    } as unknown as AuthContext;
    const name = ITEMS[0]!.name;
    // The software list returns its UTC time without a zone.
    const lastSeen = (rows: any[]) => rows.map(({ lastSeen: time }) => new Date(/^[\d-]+ [\d:.]+$/.test(time) ? `${time}Z` : time).toISOString());
    const tool = JSON.parse(await withDbAccessContext(context, () => executeTool('get_device_software', { deviceId: device.id, search: name }, auth)));

    expect({
      devicePage: lastSeen(await http(`/devices/${device.id}/software`)),
      softwareList: lastSeen(await http(`/software-inventory?search=${encodeURIComponent(name)}`)),
      softwareDevices: lastSeen(await http(`/software-inventory/${encodeURIComponent(name)}/devices`)),
      inventory: lastSeen(await http('/software/inventory')),
      deviceInventory: lastSeen(await http(`/software/inventory/${device.id}`)),
      deviceList: lastSeen((await http('/devices/query', listQuery({ include: [{ name: 'software', args: { name } }] }))).map((row) => row.projections.software)),
      portalDevice: lastSeen((await withDbAccessContext(context, () => softwareInventoryDevicePage(device.orgId, device.id, args)))!.data),
      portalSummary: lastSeen((await withDbAccessContext(context, () => softwareInventorySummary(device.orgId, args))).data),
      aiTool: lastSeen(tool.software),
    }).toEqual(Object.fromEntries([
      ['devicePage', 3], ['softwareList', 1], ['softwareDevices', 1], ['inventory', 3], ['deviceInventory', 3], ['deviceList', 1], ['portalDevice', 3], ['portalSummary', 2], ['aiTool', 1],
    ].map(([screen, rows]) => [screen, Array(rows as number).fill(at(lastReport).toISOString())])));
  });

  it('resolves an absent vulnerability detected between the full write and the confirmation', async () => {
    const device = await seedDevice();
    await ingest(device, 0);
    const [catalog] = await getTestDb().insert(vulnerabilities).values({
      cveId: `CVE-2099-${randomUUID().slice(0, 8)}`, source: 'test', description: 'unchanged report test', rawPayload: {},
    }).returning({ id: vulnerabilities.id });
    const [finding] = await getTestDb().insert(deviceVulnerabilities).values({
      orgId: device.orgId, deviceId: device.id, vulnerabilityId: catalog!.id, status: 'open', detectedAt: at(5),
    }).returning({ id: deviceVulnerabilities.id });
    const status = async () => (await getTestDb().select({ status: deviceVulnerabilities.status }).from(deviceVulnerabilities)
      .where(eq(deviceVulnerabilities.id, finding!.id)))[0]!.status;

    await correlateOrg(device.orgId, { deviceIds: [device.id] });
    expect(await status()).toBe('open');
    await ingest(device, 15);
    await correlateOrg(device.orgId, { deviceIds: [device.id] });
    expect(await status()).toBe('patched');
  });

  it.each([
    ['one changed version', [ITEMS[0]!, ITEMS[1]!, { ...ITEMS[2]!, version: '2.1' }], {}],
    ['one item fewer', ITEMS.slice(0, 2), {}],
    ['a different duplicate', [ITEMS[0]!, ITEMS[0]!, ITEMS[1]!], {}],
    ['another collector version', ITEMS, { collectorVersion: '1.0.1' }],
  ] as const)('writes in full with %s', async (_label, items, overrides) => {
    const device = await seedDevice();
    await ingest(device, 0);
    await expectFullWrite(device, 15, report([...items], overrides));
    await ingest(device, 30, report([...items], overrides));
    expect(await observations(device)).toBe(2);
  });

  it('writes in full after an agent update', async () => {
    const device = await seedDevice();
    await ingest(device, 0);
    await expectFullWrite({ ...device, agentVersion: '1.0.1' }, 15);
  });

  it('writes in full once the last full write is a day old', async () => {
    const device = await seedDevice();
    const day = SOFTWARE_INVENTORY_FULL_WRITE_INTERVAL_MS / 60_000;
    await ingest(device, 0);
    await ingest(device, day - 1);
    expect(await observations(device)).toBe(1);
    await expectFullWrite(device, day);
  });

  it('writes in full while a software removal waits for a report, and settles it', async () => {
    const device = await seedDevice();
    await ingest(device, 0);
    const [run] = await getTestDb().insert(softwareRemovalRuns).values({
      orgId: device.orgId, softwareName: 'Example Viewer', vendor: 'Example', devicesTargeted: 1,
    }).returning({ id: softwareRemovalRuns.id });
    await getTestDb().insert(softwareRemovalRunTargets).values({
      runId: run!.id, orgId: device.orgId, targetDeviceUuid: device.id, status: 'uninstalled', completedAt: at(1),
    });
    await expectFullWrite(device, 15, report(ITEMS, { observedAt: at(14).toISOString() }));
    const [target] = await getTestDb().select().from(softwareRemovalRunTargets).where(eq(softwareRemovalRunTargets.runId, run!.id));
    expect(target!.status).toBe('removed');
    await ingest(device, 30);
    expect(await observations(device)).toBe(2);
  });

  it.each(['edited', 'deleted'])('writes in full after another writer %s a stored row', async (label) => {
    const device = await seedDevice();
    await ingest(device, 0);
    const [row] = await storedRows(device);
    await getTestDb().execute(label === 'edited'
      ? sql`UPDATE software_inventory SET version = '9' WHERE id = ${row!.id}::uuid`
      : sql`DELETE FROM software_inventory WHERE id = ${row!.id}::uuid`);
    await expectFullWrite(device, 15);
  });

  it('writes in full after the device moved to another organization', async () => {
    const device = await seedDevice();
    await ingest(device, 0);
    const target = await seedDevice();
    await withSystemDbAccessContext(() => db.execute(sql`
      UPDATE devices SET org_id = ${target.orgId}::uuid, site_id = ${target.siteId}::uuid WHERE id = ${device.id}::uuid
    `));
    await expect(ingest(device, 15)).rejects.toThrow('organization mismatch');
    await expectFullWrite({ ...device, orgId: target.orgId }, 16);
  });

  it('writes in full after retention deleted the observation it would confirm', async () => {
    const device = await seedDevice();
    const { observationId } = await ingest(device, 0);
    await getTestDb().delete(softwareInventoryObservations).where(eq(softwareInventoryObservations.id, observationId));
    await expectFullWrite(device, 15);
  });

  it('writes in full after a rejected report in between', async () => {
    const device = await seedDevice();
    await ingest(device, 0);
    expect((await ingest(device, 5, report(ITEMS, { completeness: 'partial' }))).acceptedForInventory).toBe(false);
    await expectFullWrite(device, 15);
  });

  it('answers a resend of a confirmed report without undoing a newer one', async () => {
    const device = await seedDevice();
    await ingest(device, 0);
    const lost = report();
    const answer = await ingest(device, 15, lost);
    const newer = report([ITEMS[0]!]);
    await ingest(device, 30, newer);
    expect(await ingest(device, 31, lost)).toEqual(answer);
    expect((await storedRows(device)).map((row) => row.observationId)).toEqual([newer.observationId]);
  });

  it('rejects a changed report received before the confirmation', async () => {
    const device = await seedDevice();
    await ingest(device, 0);
    await ingest(device, 15);
    expect(await ingest(device, 10, report([ITEMS[0]!]))).toMatchObject({ acceptedForInventory: false, reasonCode: 'rejected_out_of_order' });
    expect(await storedRows(device)).toHaveLength(3);
  });

  it('keeps the newest content when an older report waited for its lock', async () => {
    const device = await seedDevice();
    await ingest(device, 0);
    const newer = report([ITEMS[0]!]);
    const older = report([ITEMS[1]!]);
    let arrivals: ReturnType<typeof ingest>[] = [];
    // Hold the state row so both reports queue on it, the newer one first.
    await getTestDb().transaction(async (tx) => {
      const waiting = async (count: number) => {
        for (const deadline = Date.now() + 4000; Date.now() < deadline;) {
          const [row] = await tx.execute<{ n: number }>(sql`SELECT count(DISTINCT pid)::int AS n FROM pg_locks WHERE NOT granted`);
          if (row!.n === count) return;
        }
        throw new Error(`expected ${count} waiting reports`);
      };
      await tx.execute(sql`SELECT 1 FROM device_software_inventory_state WHERE device_id = ${device.id}::uuid FOR UPDATE`);
      arrivals = [ingest(device, 18, newer)];
      await waiting(1);
      arrivals.push(ingest(device, 15, older));
      await waiting(2);
    });
    expect((await Promise.all(arrivals)).map((result) => result.reasonCode)).toEqual(['accepted_complete', 'rejected_out_of_order']);
    expect((await storedRows(device)).map((row) => row.observationId)).toEqual([newer.observationId]);
    expect((await stateOf(device)).visibleItemCount).toBe(1);
  });

  it('serves many devices at once, each from its own state', async () => {
    const first = await seedDevice();
    const fleet = [first, ...await Promise.all(Array.from({ length: 19 }, () => seedDevice(first.orgId)))];
    await Promise.all(fleet.map((device) => ingest(device, 0)));
    await Promise.all(fleet.map((device, i) => ingest(device, 15, report(i % 2 ? ITEMS : [ITEMS[0]!]))));
    expect(await Promise.all(fleet.map(observations))).toEqual(fleet.map((_, i) => i % 2 ? 1 : 2));
    expect((await Promise.all(fleet.map(storedRows))).map((rows) => rows.length)).toEqual(fleet.map((_, i) => i % 2 ? 3 : 1));
  });
});
