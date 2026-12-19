import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../db', () => ({
  db: { select: vi.fn(), execute: vi.fn(), transaction: vi.fn() },
}));

vi.mock('../db/schema', () => ({
  devices: {
    id: 'devices.id', orgId: 'devices.orgId', siteId: 'devices.siteId', isEphemeral: 'devices.isEphemeral',
    hostname: 'devices.hostname', osType: 'devices.osType', osVersion: 'devices.osVersion',
  },
  sites: { id: 'sites.id', orgId: 'sites.orgId' },
  softwareInventory: {
    id: 'softwareInventory.id', orgId: 'softwareInventory.orgId', deviceId: 'softwareInventory.deviceId',
    name: 'softwareInventory.name', vendor: 'softwareInventory.vendor', version: 'softwareInventory.version',
    lastSeen: 'softwareInventory.lastSeen',
  },
  softwarePolicies: {
    orgId: 'softwarePolicies.orgId', partnerId: 'softwarePolicies.partnerId', mode: 'softwarePolicies.mode',
    rules: 'softwarePolicies.rules', isActive: 'softwarePolicies.isActive',
  },
}));

vi.mock('./unassignedPool/selectorPredicate', async () => {
  const { sql } = await import('drizzle-orm');
  return { notParkedDeviceCondition: () => sql`not_parked` };
});

import { db } from '../db';
import { listInventory, listInventoryDevices } from './softwareInventoryReads';
import type { AuthContext } from '../middleware/auth';

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const SITE_A = 'aaaaaaaa-0000-4000-8000-00000000000a';
const SITE_B = 'bbbbbbbb-0000-4000-8000-00000000000b';

const auth = {
  scope: 'organization',
  orgId: ORG_ID,
  partnerId: null,
  accessibleOrgIds: [ORG_ID],
  orgCondition: () => undefined,
  canAccessOrg: (id: string) => id === ORG_ID,
} as unknown as AuthContext;

const listArgs = { limit: 50, offset: 0, sortBy: 'deviceCount' as const, sortOrder: 'desc' as const };

function dumpSql(value: unknown, seen = new WeakSet<object>()): string {
  if (value === null || value === undefined) return '';
  if (typeof value !== 'object') return typeof value === 'function' ? '' : String(value);
  if (seen.has(value)) return '';
  seen.add(value);
  return Reflect.ownKeys(value)
    .map((key) => `${String(key)} ${dumpSql((value as Record<PropertyKey, unknown>)[key], seen)}`)
    .join(' ');
}

function mockSiteLookup(rows: Array<{ id: string; orgId: string }>) {
  vi.mocked(db.select).mockReturnValueOnce({
    from: () => ({ where: () => ({ limit: () => Promise.resolve(rows) }) }),
  } as never);
}

function mockDrilldown(whereArgs: unknown[]) {
  const where = (w: unknown) => {
    whereArgs.push(w);
    return Object.assign(Promise.resolve([{ count: 0 }]), {
      orderBy: () => ({ limit: () => ({ offset: () => Promise.resolve([]) }) }),
    });
  };
  vi.mocked(db.select)
    .mockReturnValueOnce({ from: () => ({ innerJoin: () => ({ where }) }) } as never)
    .mockReturnValueOnce({ from: () => ({ innerJoin: () => ({ where }) }) } as never);
}

describe('softwareInventoryReads site filter', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('fails closed on a malformed allowlist: 403 before any read', async () => {
    const perms = { allowedSiteIds: 'not-an-array' as unknown as string[] };
    const result = await listInventoryDevices({ auth, perms, siteId: SITE_A, softwareName: 'Firefox', limit: 50, offset: 0 });

    expect(result).toEqual({ error: 'Access to this site denied', status: 403 });
    expect(db.select).not.toHaveBeenCalled();
  });

  it('keeps the allowlist narrowing beside the site predicate for a restricted caller', async () => {
    mockSiteLookup([{ id: SITE_A, orgId: ORG_ID }]);
    const whereArgs: unknown[] = [];
    mockDrilldown(whereArgs);

    const result = await listInventoryDevices({
      auth, perms: { allowedSiteIds: [SITE_A, SITE_B] }, siteId: SITE_A, softwareName: 'Firefox', limit: 50, offset: 0,
    });

    expect(result).toMatchObject({ data: [], pagination: { total: 0 } });
    expect(whereArgs).toHaveLength(2);
    for (const where of whereArgs) {
      const rendered = dumpSql(where);
      expect(rendered).toContain(SITE_A);
      expect(rendered).toContain(SITE_B); // the allowlist IN (...) is still there
    }
  });

  it('applies the site filter for a caller without a permissions record (no allowlist)', async () => {
    mockSiteLookup([{ id: SITE_A, orgId: ORG_ID }]);
    vi.mocked(db.execute).mockResolvedValueOnce([{ total: '0' }] as never).mockResolvedValueOnce([] as never);
    vi.mocked(db.select).mockReturnValueOnce({ from: () => ({ where: () => Promise.resolve([]) }) } as never);

    const result = await listInventory({ auth, perms: undefined, siteId: SITE_A, ...listArgs });

    expect(result).toMatchObject({ data: [], pagination: { total: 0 } });
    expect(dumpSql(vi.mocked(db.execute).mock.calls[1]?.[0])).toContain(SITE_A);
  });

  it('reads no site row when siteId is absent', async () => {
    vi.mocked(db.execute).mockResolvedValueOnce([{ total: '0' }] as never).mockResolvedValueOnce([] as never);
    vi.mocked(db.select).mockReturnValueOnce({ from: () => ({ where: () => Promise.resolve([]) }) } as never);

    await listInventory({ auth, perms: undefined, ...listArgs });

    // The only select is the policy-status map, after both aggregates.
    expect(db.select).toHaveBeenCalledTimes(1);
  });
});
