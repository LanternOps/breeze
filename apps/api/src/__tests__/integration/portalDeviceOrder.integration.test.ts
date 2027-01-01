import './setup';
import { beforeEach, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { lt, sql } from 'drizzle-orm';
import { withDbAccessContext, type DbAccessContext } from '../../db';
import { assetCheckouts, devices, portalUsers, sites } from '../../db/schema';
import { assetRoutes } from '../../routes/portal/assets';
import { devicesCsvForOrg, enrichedDevicesForOrg } from '../../services/portal/deviceReadModel';
import { createOrganization, createPartner } from './db-utils';
import { getTestDb } from './setup';

/**
 * The customer's devices and equipment stand in the order of the name they are
 * shown by, then the id. When a device was last online changes all the time, so
 * an order by it moves rows between two pages while somebody reads them.
 */
describe('portal: devices and equipment in the order of their names', () => {
  let orgId: string;
  let siteId: string;

  beforeEach(async () => {
    const admin = getTestDb();
    const partner = await createPartner();
    orgId = (await createOrganization({ partnerId: partner.id })).id;
    const [site] = await admin.insert(sites).values({ orgId, name: 'Office' }).returning({ id: sites.id });
    siteId = site!.id;
  });

  const inOrg = <T>(fn: () => Promise<T>) => {
    const ctx: DbAccessContext = { scope: 'organization', orgId, accessibleOrgIds: [orgId], accessiblePartnerIds: [], userId: null };
    return withDbAccessContext(ctx, fn);
  };

  /** One device per entry; the later an entry, the more recently it was online and changed. */
  async function seed(names: { hostname: string; displayName?: string | null }[]) {
    return getTestDb().insert(devices).values(names.map(({ hostname, displayName = null }, n) => ({
      orgId, siteId, hostname, displayName, agentId: `${orgId}-${n}`, osType: 'windows' as const,
      osVersion: '11', architecture: 'x86_64', agentVersion: 'test', status: 'online' as const,
      lastSeenAt: new Date(Date.UTC(2026, 8, 1, 0, 0, n)), updatedAt: new Date(Date.UTC(2026, 8, 1, 0, 0, n)),
    }))).returning({ id: devices.id, hostname: devices.hostname });
  }

  const MIXED = [
    { hostname: 'zulu', displayName: 'Accounting' }, // shown, and sorted, by its display name
    { hostname: 'delta' },
    { hostname: 'bravo', displayName: '' }, // an empty one is no name: the lists show the hostname
    { hostname: 'Charlie' }, // capitals do not come first
  ];
  const ORDER = ['zulu', 'bravo', 'Charlie', 'delta'];

  it('devices', async () => {
    await seed(MIXED);
    const page = await inOrg(() => enrichedDevicesForOrg(orgId, { page: 1, limit: 50, timezone: 'UTC' }));
    expect(page.data.map((d) => d.hostname)).toEqual(ORDER);
  });

  it('equipment', async () => {
    const rows = await seed([...MIXED, { hostname: 'aaa not checked out' }]);
    const [user] = await getTestDb().insert(portalUsers).values({
      orgId, email: 'buyer@example.com', name: 'Customer', status: 'active', browserAccess: 'granted',
    }).returning({ id: portalUsers.id });
    await getTestDb().insert(assetCheckouts).values(rows.slice(0, MIXED.length).map((d) => ({
      orgId, deviceId: d.id, checkedOutTo: user!.id, checkedOutAt: new Date(),
    })));
    const app = new Hono();
    app.use('*', async (c, next) => {
      c.set('portalAuth', {
        user: { id: user!.id, orgId, email: 'buyer@example.com', name: 'Customer', contactId: null, receiveNotifications: true, status: 'active' },
        token: 't', authMethod: 'bearer', timezone: 'UTC',
      });
      return inOrg(() => next());
    });
    app.route('/portal', assetRoutes);
    const res = await app.request('/portal/assets');
    expect(res.status).toBe(200);
    expect((await res.json()).data.map((d: { hostname: string }) => d.hostname)).toEqual(ORDER);
  });

  it('the CSV export holds every device once, also when some come online between two of its pages', async () => {
    // 260 devices, all of one name: only the id tells their order.
    await seed(Array.from({ length: 260 }, (_, n) => ({ hostname: `host-${String(n).padStart(3, '0')}`, displayName: 'Laptop' })));
    // The warranty end is the one free column of the export: it carries which device a line is.
    await getTestDb().execute(sql`
      insert into device_warranty (org_id, device_id, warranty_end_date)
      select org_id, id, date '2000-01-01' + substr(hostname, 6)::int from devices where org_id = ${orgId}`);

    const lines: string[] = [];
    await inOrg(async () => {
      for await (const line of devicesCsvForOrg(orgId, { timezone: 'UTC' })) {
        lines.push(line);
        if (lines.length !== 251) continue; // the head and the whole first page
        // The ten that were offline the longest report in.
        await getTestDb().update(devices).set({ lastSeenAt: new Date('2026-12-01T00:00:00Z') }).where(lt(devices.hostname, 'host-010'));
      }
    });
    const exported = lines.slice(1).map((l) => l.trim().split(',').at(-1));
    expect(exported).toHaveLength(260);
    expect(new Set(exported).size).toBe(260);
  });
});
