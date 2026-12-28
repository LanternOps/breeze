import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Tool Catalog W06 (#5221) Task B3 — `findOwnedScriptIds` reads in a fresh
 * SYSTEM context by default (every validator and enable caller), and through
 * a caller-supplied executor only when one is passed (the conversion switch,
 * whose generated scripts exist only in its own uncommitted transaction).
 */
const h = vi.hoisted(() => ({
  log: [] as string[],
  systemRows: [] as Array<{ id: string; siteId?: string | null; orgId?: string | null; partnerId?: string | null; orgPartnerId?: string | null }>,
}));

vi.mock('../../db', () => {
  const chain = (rows: () => unknown[]): unknown => {
    const proxy: unknown = new Proxy(() => {}, {
      get(_t, prop) {
        if (prop === 'then') return (res: (v: unknown) => void) => Promise.resolve(rows()).then(res);
        return () => proxy;
      },
    });
    return proxy;
  };
  // A row carries only the columns the query selects, as in the real database.
  const project = (rows: Array<Record<string, unknown>>, projection: Record<string, unknown>) =>
    rows.map((r) => Object.fromEntries(Object.entries(r).filter(([key]) => key in projection)));
  return {
    db: { select: (projection: Record<string, unknown>) => { h.log.push('db.select'); return chain(() => project(h.systemRows, projection)); } },
    runOutsideDbContext: (fn: () => unknown) => { h.log.push('runOutsideDbContext'); return fn(); },
    withSystemDbAccessContext: (fn: () => unknown, label?: string) => { h.log.push(`system:${label}`); return fn(); },
  };
});

import type { AuthContext } from '../../middleware/auth';
import {
  findOwnedDeviceGroupIds,
  findOwnedDeviceIds,
  findOwnedPartnerDeviceGroupIds,
  findOwnedScriptIds,
  findPartnerOrgDeviceGroupIds,
  restrictedReferenceReach,
} from './ownedReferences';

const ORG = '11111111-1111-4111-8111-111111111111';
const PARTNER = '22222222-2222-4222-8222-222222222222';
const A = '33333333-3333-4333-8333-333333333333';
const B = '44444444-4444-4444-8444-444444444444';

beforeEach(() => {
  h.log.length = 0;
  h.systemRows = [];
});

describe('findOwnedScriptIds', () => {
  it('without an executor it reads through a fresh system context, as before', async () => {
    h.systemRows = [{ id: A }];
    const owned = await findOwnedScriptIds({ orgId: ORG, partnerId: PARTNER }, [A, B]);
    expect(owned).toEqual(new Set([A]));
    expect(h.log).toEqual(['runOutsideDbContext', 'system:flowValidator.scripts', 'db.select']);
  });

  it('with an executor it reads through that executor only and opens no system context', async () => {
    const executorRows = [{ id: B }];
    const executorSelect = vi.fn(() => {
      const proxy: unknown = new Proxy(() => {}, {
        get(_t, prop) {
          if (prop === 'then') return (res: (v: unknown) => void) => Promise.resolve(executorRows).then(res);
          return () => proxy;
        },
      });
      return proxy;
    });
    const owned = await findOwnedScriptIds({ orgId: ORG, partnerId: PARTNER }, [A, B], { executor: { select: executorSelect } as never });
    expect(owned).toEqual(new Set([B]));
    expect(executorSelect).toHaveBeenCalledTimes(1);
    expect(h.log).toEqual([]);
  });

  it('no well-formed id reads nothing on either path', async () => {
    const executorSelect = vi.fn();
    expect(await findOwnedScriptIds({ orgId: ORG, partnerId: PARTNER }, ['nope'], { executor: { select: executorSelect } as never })).toEqual(new Set());
    expect(executorSelect).not.toHaveBeenCalled();
    expect(h.log).toEqual([]);
  });
});

describe('device and group lookups with a caller reach', () => {
  const SITE_1 = '55555555-5555-4555-8555-555555555555';
  const SITE_2 = '66666666-6666-4666-8666-666666666666';
  const C = '77777777-7777-4777-8777-777777777777';

  // The rows the organization-pinned read returns.
  beforeEach(() => {
    h.systemRows = [{ id: A, siteId: SITE_1 }, { id: B, siteId: SITE_2 }, { id: C, siteId: null }];
  });

  it.each([
    ['devices', findOwnedDeviceIds],
    ['groups', findOwnedDeviceGroupIds],
  ])('%s: without a reach every row of the organization is owned, as before', async (_kind, find) => {
    expect(await find(ORG, [A, B, C])).toEqual(new Set([A, B, C]));
  });

  it.each([
    ['devices', findOwnedDeviceIds],
    ['groups', findOwnedDeviceGroupIds],
  ])('%s: a site allowlist keeps only rows at an allowed site (a row with no site is outside it)', async (_kind, find) => {
    expect(await find(ORG, [A, B, C], { reach: { allowedSiteIds: [SITE_1] } })).toEqual(new Set([A]));
  });

  it.each([
    ['devices', findOwnedDeviceIds],
    ['groups', findOwnedDeviceGroupIds],
  ])('%s: an empty or malformed allowlist keeps nothing', async (_kind, find) => {
    expect(await find(ORG, [A, B, C], { reach: { allowedSiteIds: [] } })).toEqual(new Set());
    expect(await find(ORG, [A, B, C], { reach: { allowedSiteIds: null as unknown as string[] } })).toEqual(new Set());
  });

  it('devices: an exact-device ceiling keeps only its devices', async () => {
    expect(await findOwnedDeviceIds(ORG, [A, B, C], { reach: { allowedDeviceIds: [B] } })).toEqual(new Set([B]));
    expect(await findOwnedDeviceIds(ORG, [A, B, C], { reach: { allowedSiteIds: [SITE_1], allowedDeviceIds: [B] } })).toEqual(new Set());
  });

  it('groups: an exact-device ceiling keeps no group', async () => {
    expect(await findOwnedDeviceGroupIds(ORG, [A, B, C], { reach: { allowedDeviceIds: [A] } })).toEqual(new Set());
  });
});

describe('partner groups (#14682)', () => {
  const OTHER_PARTNER = '88888888-8888-4888-8888-888888888888';
  const OWN = '99999999-9999-4999-8999-999999999999';
  const ORG_GROUP = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const FOREIGN = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const FOREIGN_ORG_GROUP = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const SITE = '55555555-5555-4555-8555-555555555555';

  // Whatever the SQL predicate returned, each row carries its owner, and only the partner's own groups count.
  beforeEach(() => {
    h.systemRows = [
      { id: OWN, orgId: null, partnerId: PARTNER, siteId: null, orgPartnerId: null },
      { id: ORG_GROUP, orgId: ORG, partnerId: null, siteId: SITE, orgPartnerId: PARTNER },
      { id: FOREIGN, orgId: null, partnerId: OTHER_PARTNER, siteId: null, orgPartnerId: null },
      { id: FOREIGN_ORG_GROUP, orgId: '12121212-1212-4212-8212-121212121212', partnerId: null, siteId: null, orgPartnerId: OTHER_PARTNER },
    ];
  });

  it('partner groups: own partner only, never an org group or another partner\'s; a site allowlist or device ceiling sees none', async () => {
    expect(await findOwnedPartnerDeviceGroupIds(PARTNER, [OWN, ORG_GROUP, FOREIGN, FOREIGN_ORG_GROUP])).toEqual(new Set([OWN]));
    expect(h.log).toEqual(['runOutsideDbContext', 'system:flowValidator.partnerDeviceGroups', 'db.select']);
    // A partner group sits at no site: outside any allowlist, and inside no exact-device ceiling.
    expect(await findOwnedPartnerDeviceGroupIds(PARTNER, [OWN], { reach: { allowedSiteIds: [SITE] } })).toEqual(new Set());
    expect(await findOwnedPartnerDeviceGroupIds(PARTNER, [OWN], { reach: { allowedDeviceIds: [OWN] } })).toEqual(new Set());
    // A reach with neither ceiling set keeps it.
    expect(await findOwnedPartnerDeviceGroupIds(PARTNER, [OWN], { reach: {} })).toEqual(new Set([OWN]));
  });

  it('no well-formed id reads nothing', async () => {
    expect(await findOwnedPartnerDeviceGroupIds(PARTNER, ['nope'])).toEqual(new Set());
    expect(await findPartnerOrgDeviceGroupIds(PARTNER, ['nope'])).toEqual(new Set());
    expect(h.log).toEqual([]);
  });

  it('organization groups of the partner\'s organizations only; never a partner group or another partner\'s organization group', async () => {
    expect(await findPartnerOrgDeviceGroupIds(PARTNER, [OWN, ORG_GROUP, FOREIGN, FOREIGN_ORG_GROUP])).toEqual(new Set([ORG_GROUP]));
    expect(h.log).toEqual(['runOutsideDbContext', 'system:flowValidator.partnerOrgDeviceGroups', 'db.select']);
  });
});

describe('restrictedReferenceReach', () => {
  const SITE = '55555555-5555-4555-8555-555555555555';
  const DEVICE = '77777777-7777-4777-8777-777777777777';
  const orgCaller = (over: Partial<AuthContext> = {}) => ({
    scope: 'organization', orgId: ORG, partnerId: PARTNER, accessibleOrgIds: [ORG], ...over,
  }) as unknown as AuthContext;
  const partnerCaller = (over: Partial<AuthContext> = {}) => ({
    scope: 'partner', orgId: null, partnerId: PARTNER, accessibleOrgIds: [ORG], ...over,
  }) as unknown as AuthContext;
  const systemCaller = (over: Partial<AuthContext> = {}) => ({
    scope: 'system', orgId: null, partnerId: null, accessibleOrgIds: null, ...over,
  }) as unknown as AuthContext;

  it.each([
    ['an organization caller limited to a site list gets that list', orgCaller({ allowedSiteIds: [SITE] }),
      { allowedSiteIds: [SITE], allowedDeviceIds: undefined }],
    ['an organization caller limited to no sites gets the empty list', orgCaller({ allowedSiteIds: [] }),
      { allowedSiteIds: [], allowedDeviceIds: undefined }],
    ['an organization caller with neither list has no limit', orgCaller(), undefined],
    ['an exact device list with no site list gets the device list only', orgCaller({ allowedDeviceIds: [DEVICE] }),
      { allowedSiteIds: undefined, allowedDeviceIds: [DEVICE] }],
    ['a caller with both lists gets both', orgCaller({ allowedSiteIds: [SITE], allowedDeviceIds: [DEVICE] }),
      { allowedSiteIds: [SITE], allowedDeviceIds: [DEVICE] }],
    ['a partner caller carrying a site list has no limit, because the site list counts only at organization scope',
      partnerCaller({ allowedSiteIds: [SITE] }), undefined],
    ['a system caller carrying a site list has no limit', systemCaller({ allowedSiteIds: [SITE] }), undefined],
    ['a partner caller with an exact device list gets the device list only, whatever the scope',
      partnerCaller({ allowedSiteIds: [SITE], allowedDeviceIds: [DEVICE] }),
      { allowedSiteIds: undefined, allowedDeviceIds: [DEVICE] }],
  ])('%s', (_label, caller, expected) => {
    expect(restrictedReferenceReach(caller)).toStrictEqual(expected);
  });
});
