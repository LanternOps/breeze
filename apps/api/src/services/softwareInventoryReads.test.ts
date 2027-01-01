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
  deviceSoftwareInventoryState: { deviceId: 'deviceSoftwareInventoryState.deviceId', confirmedAt: 'deviceSoftwareInventoryState.confirmedAt' },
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

import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { db } from '../db';
import {
  buildInventoryTitleFilter,
  listInventory,
  listInventoryDevices,
  selectInventoryTitleKeys,
} from './softwareInventoryReads';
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
    .mockReturnValueOnce({ from: () => ({ innerJoin: () => ({ leftJoin: () => ({ where }) }) }) } as never);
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

    // The policy status is part of the two aggregates now: no select at all.
    expect(db.select).not.toHaveBeenCalled();
  });
});

/** The statement as Postgres receives it, whitespace collapsed. */
function render(value: unknown): { text: string; params: unknown[] } {
  const query = new PgDialect().sqlToQuery(value as SQL);
  return { text: query.sql.replace(/\s+/g, ' ').replace(/\( /g, '(').replace(/ \)/g, ')').trim(), params: query.params };
}

function mockListReads(rows: unknown[] = [], total = rows.length) {
  vi.mocked(db.execute)
    .mockResolvedValueOnce([{ total: String(total) }] as never)
    .mockResolvedValueOnce(rows as never);
}

const countCall = () => render(vi.mocked(db.execute).mock.calls[0]?.[0]);
const pageCall = () => render(vi.mocked(db.execute).mock.calls[1]?.[0]);

describe('softwareInventoryReads policy status in SQL', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("the order ends with lower name and lower vendor in the sort's direction", async () => {
    for (const sortOrder of ['asc', 'desc'] as const) {
      vi.resetAllMocks();
      mockListReads();
      await listInventory({ auth, perms: undefined, ...listArgs, sortOrder });

      const dir = sortOrder.toUpperCase();
      const { text } = pageCall();
      // The tie-breaker columns are the GROUP BY expressions of the titles CTE.
      expect(text).toMatch(/LOWER\(\$\d+\) AS name_key, LOWER\(COALESCE\(\$\d+, ''\)\) AS vendor_key/);
      expect(text).toContain('GROUP BY name_key, vendor_key');
      expect(text).toMatch(new RegExp(`ORDER BY t\\.device_count ${dir}, t\\.name_key ${dir}, t\\.vendor_key ${dir} LIMIT`));
    }
  });

  it('policyStatus no_policy is an IS NULL on the LEFT JOIN to the status CTE', async () => {
    mockListReads();
    await listInventory({ auth, perms: undefined, ...listArgs, policyStatus: ['no_policy', 'blocked'] });

    for (const { text, params } of [countCall(), pageCall()]) {
      expect(text).toContain(
        'LEFT JOIN policy_title_status own ON own.name_key = t.name_key AND own.vendor_key = t.vendor_key',
      );
      expect(text).toMatch(/WHERE \(ps\.policy_status IS NULL OR ps\.policy_status IN \(\$\d+\)\)/);
      expect(params).toContain('blocked');
      expect(params).not.toContain('no_policy');
    }
  });

  it('no policyStatus, or every status, filters nothing', async () => {
    for (const policyStatus of [undefined, [], ['no_policy', 'allowed', 'blocked', 'audit'] as const]) {
      vi.resetAllMocks();
      mockListReads();
      await listInventory({ auth, perms: undefined, ...listArgs, policyStatus: policyStatus as never });
      expect(pageCall().text).not.toContain('ps.policy_status IS NULL');
      expect(pageCall().text).not.toContain('ps.policy_status IN');
      // The count then needs no status at all.
      expect(countCall().text).toMatch(/FROM titles t WHERE TRUE$/);
    }
  });

  it('allowedRequired comes from the CTE row', async () => {
    mockListReads([
      {
        name: 'Zoom', vendor: 'Zoom', device_count: '2', first_seen: null, last_seen: null, version_data: null,
        policy_status: 'allowed', allowed_required: true,
      },
      {
        name: 'Slack', vendor: null, device_count: '1', first_seen: null, last_seen: null, version_data: null,
        policy_status: null, allowed_required: false,
      },
    ]);
    const result = await listInventory({ auth, perms: undefined, ...listArgs });

    expect(result).toMatchObject({
      data: [
        { name: 'Zoom', policyStatus: 'allowed', allowedRequired: true },
        { name: 'Slack', policyStatus: 'no_policy', allowedRequired: false },
      ],
      pagination: { total: 2 },
    });
    const { text } = pageCall();
    expect(text).toContain('ps.policy_status AS policy_status');
    expect(text).toContain('ps.allowed_required AS allowed_required');
    // An allowlist rule without permittedOnly = true is a required one.
    expect(text).toMatch(/bool_or\(r\.answer = 'allowed' AND r\.required\)/);
    expect(text).toContain(`stored.list = 'software' AND NOT COALESCE(rule->'permittedOnly' = 'true'::jsonb, false) AS required`);
  });

  it('blocked wins over allowed in the CTE', async () => {
    mockListReads();
    await listInventory({ auth, perms: undefined, ...listArgs });

    const { text } = pageCall();
    expect(text).toMatch(
      /CASE WHEN bool_or\(r\.answer = 'blocked'\) THEN 'blocked' WHEN bool_or\(r\.answer = 'allowed'\) THEN 'allowed' ELSE 'audit' END AS policy_status/,
    );
    // A blocked title is never "required" even when an allowlist also names it.
    expect(text).toMatch(/CASE WHEN bool_or\(r\.answer = 'blocked'\) THEN false ELSE bool_or/);
    // One row per key, the key the badge used before.
    expect(text).toMatch(/LOWER\(rule->>'name'\) AS name_key, LOWER\(COALESCE\(rule->>'vendor', ''\)\) AS vendor_key/);
  });

  it('reads only array rule lists and object rules with a string name', async () => {
    mockListReads();
    await listInventory({ auth, perms: undefined, ...listArgs });

    const { text } = pageCall();
    expect(text).toMatch(/jsonb_array_elements\(CASE WHEN jsonb_typeof\(stored\.items\) = 'array' THEN stored\.items ELSE '\[\]'::jsonb END\)/);
    expect(text).toContain(`jsonb_typeof(rule) = 'object'`);
    expect(text).toContain(`jsonb_typeof(rule->'name') = 'string'`);
  });

  // The rows themselves: softwareInventoryStatusFilter.integration.test.ts.
  it('denied reads blocked, approved reads allowed: each only in the mode that has the list', async () => {
    mockListReads();
    await listInventory({ auth, perms: undefined, ...listArgs });

    const { text } = pageCall();
    expect(text).toMatch(/\(VALUES \('software', \$\d+->'software'\), \('approved', \$\d+->'approved'\), \('denied', \$\d+->'denied'\)\) AS stored\(list, items\)/);
    expect(text).toMatch(/stored\.list = 'approved' AND \$\d+ = 'blocklist'/);
    expect(text).toMatch(/stored\.list = 'denied' AND \$\d+ = 'allowlist'/);
  });

  it('a wider denial (a wildcard, or no vendor) makes the row blocked, in the list and its count', async () => {
    mockListReads();
    await listInventory({ auth, perms: undefined, ...listArgs, policyStatus: ['blocked'] });
    for (const { text } of [countCall(), pageCall()]) {
      expect(text).toContain('wider_denial AS MATERIALIZED');
      expect(text).toContain(`CASE WHEN c.denied THEN 'blocked' ELSE own.policy_status END AS policy_status`);
      expect(text).toMatch(/MIN\(\$\d+\) AS raw_name/);
    }
  });

  it('a partner caller also reads partner-wide policies of its partner', async () => {
    const partnerAuth = {
      ...auth,
      scope: 'partner',
      partnerId: 'partner-1',
      orgCondition: () => undefined,
      canAccessOrg: () => true,
    } as unknown as AuthContext;
    mockListReads();
    await listInventory({ auth: partnerAuth, perms: undefined, orgId: ORG_ID, ...listArgs });

    const { text, params } = pageCall();
    expect(text).toMatch(/IS NULL AND \$\d+ = \$\d+\)\)/);
    expect(params).toContain('partner-1');
    expect(params).toContain(ORG_ID);
  });

  it('total is the filtered title count', async () => {
    mockListReads([], 7);
    const result = await listInventory({ auth, perms: undefined, ...listArgs, policyStatus: ['audit'] });

    expect(result).toMatchObject({ pagination: { total: 7 } });
    expect(countCall().text).toMatch(/SELECT COUNT\(\*\) AS total FROM titles t LEFT JOIN policy_title_status own/);
  });
});

describe('buildInventoryTitleFilter / selectInventoryTitleKeys', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('returns the 403 for an unreachable org and the empty marker for an empty allowlist', async () => {
    await expect(buildInventoryTitleFilter({ auth, perms: undefined, orgId: 'other-org' }))
      .resolves.toEqual({ error: 'Access to this organization denied', status: 403 });
    await expect(buildInventoryTitleFilter({ auth, perms: { allowedSiteIds: [] } }))
      .resolves.toEqual({ kind: 'empty' });
    expect(db.execute).not.toHaveBeenCalled();
  });

  it('reads keys in name then vendor order, at most limit, through the same predicate', async () => {
    mockSiteLookup([{ id: SITE_A, orgId: ORG_ID }]);
    const filter = await buildInventoryTitleFilter({
      auth, perms: { allowedSiteIds: [SITE_A] }, siteId: SITE_A, search: 'zo', policyStatus: ['allowed'],
    });
    if ('error' in filter || filter.kind === 'empty') throw new Error('expected a filter');

    vi.mocked(db.execute).mockResolvedValueOnce([
      { name: 'Zoom', vendor: 'Zoom', policy_status: 'allowed', allowed_required: false },
    ] as never);
    const rows = await selectInventoryTitleKeys(filter, 101);

    expect(rows).toEqual([{ name: 'Zoom', vendor: 'Zoom', policyStatus: 'allowed', allowedRequired: false }]);
    const { text, params } = render(vi.mocked(db.execute).mock.calls[0]?.[0]);
    expect(text).toMatch(/ORDER BY t\.name_key ASC, t\.vendor_key ASC LIMIT \$\d+$/);
    expect(text).toMatch(/WHERE \(ps\.policy_status IN \(\$\d+\)\)/);
    expect(params).toEqual(expect.arrayContaining([SITE_A, '%zo%', 'allowed', 101]));
  });
});
