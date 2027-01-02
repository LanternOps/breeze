import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

vi.mock('../db', () => ({ db: { select: vi.fn() } }));
vi.mock('./deviceListQuery/run', () => ({ runDeviceListQuery: vi.fn() }));
vi.mock('./configPolicyTargetAssignments', () => ({ listVisibleAssignmentsForTarget: vi.fn() }));

import { db } from '../db';
import { alerts, discoveredAssets } from '../db/schema';
import type { AuthContext } from '../middleware/auth';
import { runDeviceListQuery } from './deviceListQuery/run';
import { listVisibleAssignmentsForTarget } from './configPolicyTargetAssignments';
import type { UserPermissions } from './permissions';
import { buildSiteSummary } from './siteSummary';

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const SITE_ID = '33333333-3333-4333-8333-333333333333';
const site = { id: SITE_ID, orgId: ORG_ID };
const auth = { scope: 'organization', orgId: ORG_ID } as unknown as AuthContext;

const DEVICES_READ = { resource: 'devices', action: 'read' };
const ALERTS_READ = { resource: 'alerts', action: 'read' };

function perms(grants: Array<{ resource: string; action: string }>, allowedSiteIds?: string[]): UserPermissions {
  return { permissions: grants, partnerId: null, orgId: ORG_ID, roleId: 'r', scope: 'organization', ...(allowedSiteIds ? { allowedSiteIds } : {}) } as unknown as UserPermissions;
}

const dialect = new PgDialect();
const compiled = (condition: unknown) => dialect.sqlToQuery(condition as SQL);

/** Each `db.select(...).from(table)[.leftJoin(...)].where(cond)` resolves to the table's rows; the WHERE and join are captured. */
const whereByTable = new Map<unknown, unknown>();
const joinByTable = new Map<unknown, unknown>();
function setupDb(rowsByTable: Map<unknown, unknown[]>) {
  vi.mocked(db.select).mockImplementation(() => ({
    from: (table: unknown) => {
      const where = (condition: unknown) => {
        whereByTable.set(table, condition);
        return Promise.resolve(rowsByTable.get(table) ?? []);
      };
      return {
        where,
        leftJoin: (_joined: unknown, on: unknown) => {
          joinByTable.set(table, on);
          return { where };
        },
      };
    },
  }) as never);
}

describe('buildSiteSummary', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    whereByTable.clear();
    joinByTable.clear();
    setupDb(new Map<unknown, unknown[]>([
      [alerts, [{ open: '3', critical: '1', high: '2' }]],
      [discoveredAssets, [{ total: '4' }]],
    ]));
    vi.mocked(runDeviceListQuery).mockResolvedValue({
      data: [], pagination: { page: 1, pageSize: 10, total: 9 },
      classCounts: { agent: 5, network: 3, manual: 1 }, appliedSort: null, evaluatedAt: '',
    } as never);
    vi.mocked(listVisibleAssignmentsForTarget).mockResolvedValue({ ok: true, rows: [{}, {}] as never });
  });

  it('every section with devices:read and alerts:read', async () => {
    const summary = await buildSiteSummary(site, auth, perms([DEVICES_READ, ALERTS_READ]));
    expect(summary).toEqual({
      siteId: SITE_ID,
      orgId: ORG_ID,
      devices: { agent: 5, network: 3, manual: 1 },
      alerts: { open: 3, critical: 1, high: 2 },
      discoveredAssets: { total: 4 },
      policies: { assignedHere: 2 },
    });
  });

  it('omits alerts without alerts:read, and reads no alert', async () => {
    const summary = await buildSiteSummary(site, auth, perms([DEVICES_READ]));
    expect(summary).not.toHaveProperty('alerts');
    expect(summary).toHaveProperty('devices');
    expect(whereByTable.has(alerts)).toBe(false);
  });

  it('omits devices, discoveredAssets and policies without devices:read, and reads none of them', async () => {
    const summary = await buildSiteSummary(site, auth, perms([ALERTS_READ]));
    expect(Object.keys(summary).sort()).toEqual(['alerts', 'orgId', 'siteId']);
    expect(runDeviceListQuery).not.toHaveBeenCalled();
    expect(listVisibleAssignmentsForTarget).not.toHaveBeenCalled();
    expect(whereByTable.has(discoveredAssets)).toBe(false);
  });

  it('no grant: only the site ids, never a zero', async () => {
    expect(await buildSiteSummary(site, auth, perms([]))).toEqual({ siteId: SITE_ID, orgId: ORG_ID });
  });

  it('a missing or non-numeric count fails the whole summary, never a zero', async () => {
    setupDb(new Map<unknown, unknown[]>([[alerts, []], [discoveredAssets, [{ total: '4' }]]]));
    await expect(buildSiteSummary(site, auth, perms([ALERTS_READ]))).rejects.toThrow('alerts.open is not a count');
    setupDb(new Map<unknown, unknown[]>([[discoveredAssets, [{ total: 'x' }]]]));
    await expect(buildSiteSummary(site, auth, perms([DEVICES_READ]))).rejects.toThrow('discoveredAssets.total is not a count');
  });

  it("devices: the Devices tab's own query (site's organization, siteId equals, every class, default settings), counted", async () => {
    const permissions = perms([DEVICES_READ], [SITE_ID]);
    await buildSiteSummary(site, auth, permissions);
    expect(runDeviceListQuery).toHaveBeenCalledTimes(1);
    const [callAuth, callPerms, query, options] = vi.mocked(runDeviceListQuery).mock.calls[0]!;
    expect(callAuth).toBe(auth);
    expect(callPerms).toBe(permissions);
    expect(query).toEqual({
      scope: { orgIds: [ORG_ID] },
      class: 'all',
      filter: { operator: 'AND', conditions: [{ field: 'siteId', operator: 'equals', value: SITE_ID }] },
      page: 1,
      pageSize: 10,
    });
    expect(options).toEqual({ countOnly: true });
  });

  it('alerts: open (active, acknowledged) owned by the site, in its organization, with the organization-qualified device join', async () => {
    await buildSiteSummary(site, auth, perms([ALERTS_READ]));
    const where = compiled(whereByTable.get(alerts));
    expect(where.sql).toContain('"alerts"."org_id" = $');
    expect(where.sql).toContain('coalesce("alerts"."topology_site_id", "devices"."site_id") = $');
    expect(where.sql).toContain('"alerts"."status" in (');
    expect(where.params).toEqual(expect.arrayContaining([ORG_ID, SITE_ID, 'active', 'acknowledged']));
    expect(where.params).not.toContain('resolved');
    const on = compiled(joinByTable.get(alerts));
    expect(on.sql).toBe('("alerts"."device_id" = "devices"."id" and "alerts"."org_id" = "devices"."org_id")');
  });

  it("alerts: a site-restricted caller keeps the list's site-scope predicate", async () => {
    await buildSiteSummary(site, auth, perms([ALERTS_READ], [SITE_ID]));
    const where = compiled(whereByTable.get(alerts));
    expect(where.sql).toContain('"alerts"."topology_site_id" in (');
    expect(where.sql).toContain('"devices"."site_id" in (');
  });

  it('discoveredAssets: the asset list conditions with the organization and only siteId', async () => {
    await buildSiteSummary(site, auth, perms([DEVICES_READ]));
    const where = compiled(whereByTable.get(discoveredAssets));
    expect(where.sql).toBe('("discovered_assets"."org_id" = $1 and "discovered_assets"."site_id" = $2)');
    expect(where.params).toEqual([ORG_ID, SITE_ID]);
  });

  it('policies: the rows the Policies tab lists for this site, after its visibility filter', async () => {
    await buildSiteSummary(site, auth, perms([DEVICES_READ]));
    expect(listVisibleAssignmentsForTarget).toHaveBeenCalledWith(auth, 'site', SITE_ID);
  });

  it('policies: absent when the Policies tab would refuse the caller', async () => {
    vi.mocked(listVisibleAssignmentsForTarget).mockResolvedValue({ ok: false, error: 'denied' });
    const summary = await buildSiteSummary(site, auth, perms([DEVICES_READ]));
    expect(summary).not.toHaveProperty('policies');
    expect(summary).toHaveProperty('discoveredAssets');
  });

  it('a failing section rejects the whole summary', async () => {
    vi.mocked(runDeviceListQuery).mockRejectedValue(new Error('statement failed'));
    await expect(buildSiteSummary(site, auth, perms([DEVICES_READ, ALERTS_READ]))).rejects.toThrow('statement failed');
  });
});
