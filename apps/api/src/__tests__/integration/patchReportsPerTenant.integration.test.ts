/**
 * What a device reports about a patch stays with that device's tenant.
 *
 * `patches` is one global row per (source, external_id). Two organizations
 * under two partners each have one device that reports the same update with a
 * different description and reboot flag. Each tenant's device view, patch list
 * and patch-job eligibility must show its own device's values, a catalog row
 * that only one tenant's device reported must not be listed to the other, and
 * one device can add only a bounded number of new catalog rows.
 *
 * Prerequisites:
 *   pnpm test-stack up
 * Run:
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/patchReportsPerTenant.integration.test.ts
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { getTestDb } from './setup';
import { devicePatches, patchApprovals, patchPolicies, patches } from '../../db/schema';
import {
  approvedFor,
  buildUserApp,
  deviceView,
  listAll,
  patchIdFor,
  pendingOf,
  postWithMfa,
  reportPending,
  reportTo,
  seedDevice,
  systemClient,
  tenant,
  update,
  type ListRow,
} from './patchPerTenantFixtures';

describe('patch reports stay with the reporting tenant', () => {
  async function sharedReport() {
    const app = buildUserApp();
    const a = await tenant(app);
    const b = await tenant(app);
    const externalId = `KB${Date.now()}${randomUUID().slice(0, 4)}`;
    expect((await reportPending(a.orgId, a.device.agentId, [update(externalId, 'Alpha notes', true)])).status).toBe(200);
    expect((await reportPending(b.orgId, b.device.agentId, [update(externalId, 'Bravo notes', false)])).status).toBe(200);
    return { a, b, externalId, patchId: await patchIdFor(externalId) };
  }

  it('each tenant\'s device view shows its own device\'s description and reboot flag', async () => {
    const { a, b, externalId, patchId } = await sharedReport();
    const aRow = pendingOf(await deviceView(a.client, a.device.id)).find((p) => p.id === patchId);
    const bRow = pendingOf(await deviceView(b.client, b.device.id)).find((p) => p.id === patchId);
    expect(aRow?.description).toBe('Alpha notes');
    expect(aRow?.requiresReboot).toBe(true);
    expect(bRow?.description).toBe('Bravo notes');
    expect(bRow?.requiresReboot).toBe(false);

    // A later report from tenant B does not move tenant A's values.
    expect((await reportPending(b.orgId, b.device.agentId, [update(externalId, 'Bravo again', false)])).status).toBe(200);
    const aAgain = pendingOf(await deviceView(a.client, a.device.id)).find((p) => p.id === patchId);
    expect(aAgain?.description).toBe('Alpha notes');
    expect(aAgain?.requiresReboot).toBe(true);
  });

  it('each tenant\'s patch list shows its own devices\' description and reboot flag', async () => {
    const { a, b, patchId } = await sharedReport();
    const aList = (await listAll(a.client)).find((p) => p.id === patchId);
    const bList = (await listAll(b.client)).find((p) => p.id === patchId);
    expect(aList?.description).toBe('Alpha notes');
    expect(aList?.requiresReboot).toBe(true);
    expect(bList?.description).toBe('Bravo notes');
    expect(bList?.requiresReboot).toBe(false);
  });

  it('each tenant\'s patch job takes the reboot flag from its own device', async () => {
    const { a, b, patchId } = await sharedReport();
    expect((await approvedFor(a, patchId))?.requiresReboot).toBe(true);
    expect((await approvedFor(b, patchId))?.requiresReboot).toBe(false);
  });

  it('a device that reports no reboot flag or description does not inherit another tenant\'s', async () => {
    const app = buildUserApp();
    const a = await tenant(app);
    const b = await tenant(app);
    const externalId = `KB${Date.now()}${randomUUID().slice(0, 4)}`;

    expect((await reportPending(a.orgId, a.device.agentId, [update(externalId, 'Alpha notes', true)])).status).toBe(200);
    const silent = { name: `Cumulative Update ${externalId}`, externalId, source: 'microsoft', severity: 'critical', category: 'security' };
    expect((await reportPending(b.orgId, b.device.agentId, [silent])).status).toBe(200);
    const patchId = await patchIdFor(externalId);

    const bRow = pendingOf(await deviceView(b.client, b.device.id)).find((p) => p.id === patchId);
    expect(bRow?.description ?? null).toBeNull();
    expect(bRow?.requiresReboot).toBe(false);
    expect((await approvedFor(b, patchId))?.requiresReboot).toBe(false);
  });

  it('a catalog row only another tenant\'s device reported is not listed or readable', async () => {
    const app = buildUserApp();
    const a = await tenant(app);
    const b = await tenant(app);
    const onlyA = `KB${Date.now()}${randomUUID().slice(0, 4)}`;
    expect((await reportPending(a.orgId, a.device.agentId, [update(onlyA, 'Alpha only', true)])).status).toBe(200);
    const patchId = await patchIdFor(onlyA);

    expect((await listAll(a.client)).some((p) => p.id === patchId)).toBe(true);
    expect((await listAll(b.client)).some((p) => p.id === patchId)).toBe(false);

    expect((await a.client.get(`/patches/${patchId}`)).status).toBe(200);
    expect((await b.client.get(`/patches/${patchId}`)).status).toBe(404);

    // Partner B's update ring patch list.
    const [ring] = await getTestDb()
      .insert(patchPolicies)
      .values({ partnerId: b.partnerId, kind: 'ring', name: `ring-${randomUUID().slice(0, 8)}` })
      .returning({ id: patchPolicies.id });
    const ringRes = await b.client.get(`/update-rings/${ring!.id}/patches?limit=200`);
    expect(ringRes.status).toBe(200);
    const ringRows = ((await ringRes.json()) as { data: ListRow[] }).data;
    expect(ringRows.some((p) => p.id === patchId)).toBe(false);
  });

  it('a partner cannot approve a catalog row only another tenant\'s device reported', async () => {
    const app = buildUserApp();
    const a = await tenant(app);
    const b = await tenant(app);
    const onlyA = `KB${Date.now()}${randomUUID().slice(0, 4)}`;
    const ownB = `KB${Date.now()}${randomUUID().slice(0, 4)}B`;
    expect((await reportPending(a.orgId, a.device.agentId, [update(onlyA, 'Alpha only', true)])).status).toBe(200);
    expect((await reportPending(b.orgId, b.device.agentId, [update(ownB, 'Bravo only', false)])).status).toBe(200);
    const aPatch = await patchIdFor(onlyA);
    const bPatch = await patchIdFor(ownB);

    for (const action of ['approve', 'decline', 'defer'] as const) {
      const body = action === 'defer' ? { deferUntil: new Date(Date.now() + 86_400_000).toISOString() } : {};
      expect((await postWithMfa(app, b, `/patches/${aPatch}/${action}`, body)).status).toBe(404);
    }
    expect((await postWithMfa(app, b, `/patches/${bPatch}/approve`, {})).status).toBe(200);

    const bulk = await postWithMfa(app, b, '/patches/bulk-approve', { patchIds: [aPatch, bPatch] });
    expect(bulk.status).toBe(200);
    const bulkBody = (await bulk.json()) as { approved?: string[]; failed?: string[] };
    expect(bulkBody.approved).toEqual([bPatch]);
    expect(bulkBody.failed).toEqual([aPatch]);

    const [row] = await getTestDb()
      .select({ n: sql<number>`count(*)::int` })
      .from(patchApprovals)
      .where(and(eq(patchApprovals.partnerId, b.partnerId), eq(patchApprovals.patchId, aPatch)));
    expect(Number(row?.n ?? 0)).toBe(0);
  });

  it('a report on a row another tenant created leaves the shared description and reboot flag untouched', async () => {
    const app = buildUserApp();
    const a = await tenant(app);
    const b = await tenant(app);
    const externalId = `KB${Date.now()}${randomUUID().slice(0, 4)}`;
    const shared = async () => {
      const rows = await getTestDb().execute<{ description: string | null; requires_reboot: boolean }>(
        sql`SELECT description, requires_reboot FROM patches WHERE external_id = ${externalId}`,
      );
      return rows[0]!;
    };

    // Tenant B's device creates the row without a description or reboot flag.
    const silent = { name: `Cumulative Update ${externalId}`, externalId, source: 'microsoft', severity: 'critical', category: 'security' };
    expect((await reportPending(b.orgId, b.device.agentId, [silent])).status).toBe(200);
    // Tenant A's device then reports both, twice.
    expect((await reportPending(a.orgId, a.device.agentId, [update(externalId, 'Alpha notes', true)])).status).toBe(200);
    expect((await reportPending(a.orgId, a.device.agentId, [update(externalId, 'Alpha again', true)])).status).toBe(200);

    expect(await shared()).toEqual({ description: null, requires_reboot: false });
    const patchId = await patchIdFor(externalId);
    const bRow = pendingOf(await deviceView(b.client, b.device.id)).find((p) => p.id === patchId);
    expect(bRow?.description ?? null).toBeNull();
    expect(bRow?.requiresReboot).toBe(false);
    expect((await approvedFor(b, patchId))?.requiresReboot).toBe(false);
    expect((await listAll(b.client)).find((p) => p.id === patchId)?.description ?? null).toBeNull();
  });

  it('an organization-scope caller with no organization filter cannot list or fetch another tenant\'s row', async () => {
    const app = buildUserApp();
    const a = await tenant(app);
    const c = await tenant(app, 'organization');
    const onlyA = `KB${Date.now()}${randomUUID().slice(0, 4)}`;
    const ownC = `KB${Date.now()}${randomUUID().slice(0, 4)}C`;
    expect((await reportPending(a.orgId, a.device.agentId, [update(onlyA, 'Alpha only', true)])).status).toBe(200);
    expect((await reportPending(c.orgId, c.device.agentId, [update(ownC, 'Charlie only', false)])).status).toBe(200);
    const aPatch = await patchIdFor(onlyA);
    const cPatch = await patchIdFor(ownC);

    const cList = await listAll(c.client);
    expect(cList.some((p) => p.id === cPatch)).toBe(true);
    expect(cList.some((p) => p.id === aPatch)).toBe(false);
    expect((await c.client.get(`/patches/${cPatch}`)).status).toBe(200);
    expect((await c.client.get(`/patches/${aPatch}`)).status).toBe(404);
  });

  it('system scope still sees the whole catalog', async () => {
    const app = buildUserApp();
    const a = await tenant(app);
    const b = await tenant(app);
    const system = await systemClient(app);
    const onlyA = `KB${Date.now()}${randomUUID().slice(0, 4)}A`;
    const onlyB = `KB${Date.now()}${randomUUID().slice(0, 4)}B`;
    expect((await reportPending(a.orgId, a.device.agentId, [update(onlyA, 'Alpha only', true)])).status).toBe(200);
    expect((await reportPending(b.orgId, b.device.agentId, [update(onlyB, 'Bravo only', false)])).status).toBe(200);
    const aPatch = await patchIdFor(onlyA);
    const bPatch = await patchIdFor(onlyB);

    const list = await listAll(system);
    expect(list.some((p) => p.id === aPatch)).toBe(true);
    expect(list.some((p) => p.id === bPatch)).toBe(true);
    expect((await system.get(`/patches/${aPatch}`)).status).toBe(200);
    expect((await system.get(`/patches/${bPatch}`)).status).toBe(200);
  });
});

describe('new catalog rows one device can add are bounded', () => {
  const saved = {
    perRequest: process.env.PATCH_CATALOG_NEW_ROWS_PER_REQUEST,
    perDay: process.env.PATCH_CATALOG_NEW_ROWS_PER_DEVICE_DAY,
  };
  afterEach(() => {
    if (saved.perRequest === undefined) delete process.env.PATCH_CATALOG_NEW_ROWS_PER_REQUEST;
    else process.env.PATCH_CATALOG_NEW_ROWS_PER_REQUEST = saved.perRequest;
    if (saved.perDay === undefined) delete process.env.PATCH_CATALOG_NEW_ROWS_PER_DEVICE_DAY;
    else process.env.PATCH_CATALOG_NEW_ROWS_PER_DEVICE_DAY = saved.perDay;
  });

  it('stores at most the per-request and per-day number of new rows, defers the rest, and keeps existing rows', async () => {
    process.env.PATCH_CATALOG_NEW_ROWS_PER_REQUEST = '5';
    process.env.PATCH_CATALOG_NEW_ROWS_PER_DEVICE_DAY = '7';
    const app = buildUserApp();
    const a = await tenant(app);
    const prefix = `KBCAP${Date.now()}${randomUUID().slice(0, 4)}-`;
    const ids = Array.from({ length: 9 }, (_, i) => `${prefix}${String(i).padStart(2, '0')}`);
    const entries = ids.map((id) => update(id, 'notes', false));
    // Duplicates in one report count once.
    const withDuplicates = [...entries, ...entries.slice(0, 3)];

    const countRows = async () => {
      const [row] = await getTestDb()
        .select({ n: sql<number>`count(*)::int` })
        .from(patches)
        .where(inArray(patches.externalId, ids));
      return Number(row?.n ?? 0);
    };
    const countDeviceRows = async () => {
      const [row] = await getTestDb()
        .select({ n: sql<number>`count(*)::int` })
        .from(devicePatches)
        .innerJoin(patches, eq(patches.id, devicePatches.patchId))
        .where(and(eq(devicePatches.deviceId, a.device.id), inArray(patches.externalId, ids)));
      return Number(row?.n ?? 0);
    };

    const first = await reportPending(a.orgId, a.device.agentId, withDuplicates);
    expect(first.status).toBe(200);
    expect(await countRows()).toBe(5);
    expect(first.body.deferred).toBe(4);
    expect(await countDeviceRows()).toBe(5);

    const second = await reportPending(a.orgId, a.device.agentId, entries);
    expect(second.status).toBe(200);
    expect(await countRows()).toBe(7);
    expect(second.body.deferred).toBe(2);
    // Rows that already exist are always recorded for the device.
    expect(await countDeviceRows()).toBe(7);

    const third = await reportPending(a.orgId, a.device.agentId, entries);
    expect(third.status).toBe(200);
    expect(await countRows()).toBe(7);
    expect(third.body.deferred).toBe(2);
    expect(await countDeviceRows()).toBe(7);

    // Another device can still add the remaining rows: the ceiling is per device.
    const other = await seedDevice(a.orgId, a.client.env.site.id);
    const fourth = await reportPending(a.orgId, other.agentId, entries);
    expect(fourth.status).toBe(200);
    expect(await countRows()).toBe(9);
    expect(fourth.body.deferred).toBe(0);
  });
  it('the combined and installed routes share one request\'s ceiling and the device\'s daily window', async () => {
    process.env.PATCH_CATALOG_NEW_ROWS_PER_REQUEST = '5';
    process.env.PATCH_CATALOG_NEW_ROWS_PER_DEVICE_DAY = '7';
    const app = buildUserApp();
    const a = await tenant(app);
    const prefix = `capmix-${Date.now()}-${randomUUID().slice(0, 4)}-`;
    const key = (kind: string, i: number) => `${prefix}${kind}${String(i).padStart(2, '0')}`;
    const pendingKeys = Array.from({ length: 4 }, (_, i) => key('p', i));
    const installedKeys = Array.from({ length: 4 }, (_, i) => key('i', i));
    const laterKeys = Array.from({ length: 4 }, (_, i) => key('z', i));
    const row = (externalId: string) => ({ name: externalId, source: 'third_party', externalId, packageId: externalId, version: '1.0.0' });
    const countRows = async (ids: string[]) => {
      const [r] = await getTestDb()
        .select({ n: sql<number>`count(*)::int` })
        .from(patches)
        .where(inArray(patches.externalId, ids));
      return Number(r?.n ?? 0);
    };

    // One combined request: 4 pending + 4 installed new keys, 5 per request.
    const combined = await reportTo(a.orgId, a.device.agentId, '/patches', {
      patches: pendingKeys.map(row),
      installed: installedKeys.map((id) => ({ ...row(id), installedAt: '2026-01-05T00:00:00Z' })),
    });
    expect(combined.status).toBe(200);
    expect(await countRows([...pendingKeys, ...installedKeys])).toBe(5);

    // The installed route draws on the same daily window: 7 - 5 = 2 left.
    const installed = await reportTo(a.orgId, a.device.agentId, '/patches/installed', {
      installed: laterKeys.map((id) => ({ ...row(id), installedAt: '2026-01-05T00:00:00Z' })),
    });
    expect(installed.status).toBe(200);
    expect(await countRows(laterKeys)).toBe(2);
    expect(installed.body.deferred).toBe(2);
  });
});
