/**
 * `device_patches.pending_since` over real scans (#15191). Real Postgres, RLS
 * enforced, through the real agent route.
 *
 * Every scan first marks the pending rows 'missing' and then writes the reported
 * ones back, so a clock that restarts on 'missing' would restart on every scan.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { beforeEach, describe, expect, it } from 'vitest';
import { devicePatches, devices, patches } from '../../db/schema';
import { patchesRoutes } from '../../routes/agents/patches';
import { createDevice, createOrganization, createPartner, createSite } from './db-utils';
import { replayMigration } from './replayMigration';
import { getTestDb } from './setup';

const BACKFILL = '2027-03-02-140300-device-patches-pending-since-backfill.sql';
const LONG_AGO = '2026-01-10 08:00:00';

let device: { id: string; agentId: string; orgId: string };

beforeEach(async () => {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const { id } = await createDevice({ orgId: org.id, siteId: site.id });
  const [row] = await getTestDb().update(devices).set({ osType: 'windows' }).where(eq(devices.id, id))
    .returning({ id: devices.id, agentId: devices.agentId, orgId: devices.orgId });
  device = row!;
});

const put = async (path: string, body: Record<string, unknown>) => {
  const app = new Hono().use('*', async (c, next) => {
    c.set('agent', { deviceId: device.id, orgId: device.orgId, agentId: device.agentId, partnerId: null, role: 'agent' } as never);
    await next();
  }).route('/agents', patchesRoutes);
  const res = await app.request(`/agents/${device.agentId}/${path}`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  expect(res.status, await res.clone().text()).toBe(200);
};
/** A full scan that looked at Windows Update and at the third-party apps. */
const scan = (...found: unknown[]) => put('patches/pending', { full: true, coveredSources: ['microsoft', 'third_party'], patches: found });
const inventory = (...installed: unknown[]) => put('patches/installed', { installed });

const windowsUpdate = () => ({ name: 'Cumulative Update', source: 'microsoft', externalId: `KB${randomUUID().slice(0, 8)}` });
const app = (version: string, externalId: string) => ({ name: 'App', source: 'third_party', externalId, version });

interface Row { status: string; pendingSince: string | null; startedAtCreation: boolean; startedNow: boolean }
const read = async (externalId: string): Promise<Row> => {
  const [row] = await getTestDb().select({
    status: devicePatches.status,
    pendingSince: sql<string | null>`${devicePatches.pendingSince}::text`,
    startedAtCreation: sql<boolean>`${devicePatches.pendingSince} IS NOT DISTINCT FROM ${devicePatches.createdAt}`,
    startedNow: sql<boolean>`COALESCE(${devicePatches.pendingSince} > now() - interval '5 minutes', false)`,
  }).from(devicePatches).innerJoin(patches, eq(patches.id, devicePatches.patchId))
    .where(and(eq(devicePatches.deviceId, device.id), eq(patches.externalId, externalId)));
  return row!;
};
/** Move the row's creation and its clock to a date long before the next scan. */
const age = (externalId: string) => getTestDb().execute(sql`
  UPDATE device_patches dp SET pending_since = ${LONG_AGO}::timestamp, created_at = ${LONG_AGO}::timestamp
    FROM patches p WHERE p.id = dp.patch_id AND p.external_id = ${externalId} AND dp.device_id = ${device.id}::uuid`);

describe('device_patches.pending_since', () => {
  it('starts with the row and is kept by every later scan', async () => {
    const update = windowsUpdate();
    await scan(update);
    expect(await read(update.externalId)).toMatchObject({ status: 'pending', startedAtCreation: true, startedNow: true });

    await age(update.externalId);
    await scan(update);
    await scan(update);
    expect(await read(update.externalId)).toMatchObject({ status: 'pending', pendingSince: LONG_AGO });
  });

  it('is kept by a scan that misses the update, and by the next one that finds it', async () => {
    const update = windowsUpdate();
    await scan(update);
    await age(update.externalId);
    await scan();
    expect(await read(update.externalId)).toMatchObject({ status: 'missing', pendingSince: LONG_AGO });
    await scan(update);
    expect(await read(update.externalId)).toMatchObject({ status: 'pending', pendingSince: LONG_AGO });
  });

  it('is cleared by an install, and an update that comes back starts again', async () => {
    const update = windowsUpdate();
    await scan(update);
    await age(update.externalId);
    await scan();
    await inventory({ ...update, installedAt: '2026-02-01' });
    expect(await read(update.externalId)).toMatchObject({ status: 'installed', pendingSince: null });

    await scan(update);
    expect(await read(update.externalId)).toMatchObject({ status: 'pending', startedNow: true, startedAtCreation: false });
  });

  it('is empty for an app that was only ever installed', async () => {
    const id = `winget:Vendor.${randomUUID()}`;
    await inventory(app('1.0', id));
    expect(await read(id)).toMatchObject({ status: 'installed', pendingSince: null });
  });

  it('keeps running while only the offered version of an app changes', async () => {
    const id = `winget:Vendor.${randomUUID()}`;
    await scan(app('2.0', id));
    await inventory(app('1.0', id));
    await age(id);
    await scan(app('3.0', id));
    await inventory(app('1.0', id));
    expect(await read(id)).toMatchObject({ status: 'pending', pendingSince: LONG_AGO });
  });

  it('starts again when the app was updated and a newer version is already out', async () => {
    const id = `winget:Vendor.${randomUUID()}`;
    await scan(app('2.0', id));
    await inventory(app('1.0', id));
    await age(id);
    await scan(app('3.0', id));
    await inventory(app('2.0', id));
    expect(await read(id)).toMatchObject({ status: 'pending', startedNow: true });

    // The next report of the same version leaves it alone.
    await age(id);
    await inventory(app('2.0', id));
    expect(await read(id)).toMatchObject({ status: 'pending', pendingSince: LONG_AGO });
  });

  it.each([['an older version', '1.0'], ['no version', undefined]])('does not start again for %s', async (_, version) => {
    const id = `winget:Vendor.${randomUUID()}`;
    await scan(app('3.0', id));
    await inventory(app('2.0', id));
    await age(id);
    await inventory({ ...app('2.0', id), version });
    expect(await read(id)).toMatchObject({ status: 'pending', pendingSince: LONG_AGO });
  });

  it('is cleared when the installed version reaches the target of a source that could not be scanned', async () => {
    const id = `winget:Vendor.${randomUUID()}`;
    await scan(app('2.0', id));
    await age(id);
    await inventory(app('2.0', id));
    expect(await read(id)).toMatchObject({ status: 'installed', pendingSince: null });
  });

  it('the backfill starts the rows that are pending now at their creation, once, and no other row', async () => {
    const [open, running, installed] = [windowsUpdate(), windowsUpdate(), windowsUpdate()];
    await scan(open, running);
    await inventory(installed);
    await age(open.externalId);
    await getTestDb().execute(sql`
      UPDATE device_patches dp SET pending_since = NULL FROM patches p
       WHERE p.id = dp.patch_id AND p.external_id = ${open.externalId} AND dp.device_id = ${device.id}::uuid`);
    const before = await read(running.externalId);

    await replayMigration(BACKFILL);
    await replayMigration(BACKFILL);
    expect(await read(open.externalId)).toMatchObject({ pendingSince: LONG_AGO, startedAtCreation: true });
    expect(await read(running.externalId)).toEqual(before);
    expect(await read(installed.externalId)).toMatchObject({ status: 'installed', pendingSince: null });
  });
});
