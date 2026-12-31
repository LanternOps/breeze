import { beforeEach, describe, expect, it, vi } from 'vitest';

const BLOCKED_ORG_ID = '22222222-2222-2222-2222-222222222222';
const CALLER_ORG_ID = '33333333-3333-3333-3333-333333333333';
const CALLER_PARTNER_ID = '44444444-4444-4444-4444-444444444444';

const selectMock = vi.fn();
const selectDistinctMock = vi.fn();

// Per-test auth context injected by the requireScope stub. Defaults to a
// system-scope caller in beforeEach; tests override to exercise org/partner
// scoping of the observed query.
let currentAuth: Record<string, unknown>;

function systemAuth() {
  return {
    scope: 'system',
    orgId: null,
    partnerId: null,
    canAccessOrg: (orgId: string) => orgId !== BLOCKED_ORG_ID,
  };
}

vi.mock('drizzle-orm', () => {
  const sql = ((strings: TemplateStringsArray, ...values: unknown[]) => ({ strings, values })) as unknown;

  return {
    and: (...conditions: unknown[]) => ({ op: 'and', conditions }),
    eq: (left: unknown, right: unknown) => ({ op: 'eq', left, right }),
    inArray: (left: unknown, right: unknown) => ({ op: 'inArray', left, right }),
    sql,
  };
});

vi.mock('../../db', () => ({
  db: {
    select: (...args: unknown[]) => selectMock(...args),
    selectDistinct: (...args: unknown[]) => selectDistinctMock(...args),
  },
}));

vi.mock('../../db/schema', () => ({
  patches: {
    id: 'patches.id',
    source: 'patches.source',
    packageId: 'patches.packageId',
    vendor: 'patches.vendor',
    title: 'patches.title',
    curatedCatalogId: 'patches.curatedCatalogId',
  },
  devices: {
    id: 'devices.id',
    orgId: 'devices.orgId',
    siteId: 'devices.siteId',
  },
  devicePatches: {
    patchId: 'devicePatches.patchId',
    deviceId: 'devicePatches.deviceId',
    reportedPackageId: 'devicePatches.reportedPackageId',
    reportedVendor: 'devicePatches.reportedVendor',
    reportedTitle: 'devicePatches.reportedTitle',
  },
  organizations: {
    id: 'organizations.id',
    partnerId: 'organizations.partnerId',
  },
  thirdPartyPackageCatalog: {
    source: 'thirdPartyPackageCatalog.source',
    packageId: 'thirdPartyPackageCatalog.packageId',
    vendor: 'thirdPartyPackageCatalog.vendor',
    friendlyName: 'thirdPartyPackageCatalog.friendlyName',
  },
}));

// Mirrors prod gate semantics: 403 unless the caller holds exactly the
// granted permission.
let grantedPermission: string | null = 'devices:read';

vi.mock('../../middleware/auth', () => ({
  requireScope: vi.fn(() => async (c: any, next: any) => {
    c.set('auth', currentAuth);
    await next();
  }),
  requirePermission: vi.fn((resource: string, action: string) => async (c: any, next: any) => {
    if (`${resource}:${action}` !== grantedPermission) {
      return c.json({ error: 'Forbidden' }, 403);
    }
    return next();
  }),
}));

import { appOptionsRoutes } from './appOptions';

function selectRows(rows: unknown[]) {
  return {
    from: vi.fn().mockResolvedValue(rows),
  };
}

/** The observed query reads device rows: device_patches ⨝ devices ⨝ patches. */
function selectDistinctRows(rows: unknown[]) {
  const where = vi.fn().mockResolvedValue(rows);
  const joined = { innerJoin: vi.fn(), where };
  joined.innerJoin.mockReturnValue(joined);
  return { from: vi.fn().mockReturnValue(joined), where };
}

/** Conditions object the observed (selectDistinct) query was filtered with. */
function observedWhereMock() {
  return selectDistinctMock.mock.results[0]?.value.where;
}

describe('GET /app-options', () => {
  beforeEach(() => {
    selectMock.mockReset();
    selectDistinctMock.mockReset();
    currentAuth = systemAuth();
    grantedPermission = 'devices:read';
  });

  it.each([[['site-a']], [[]]])('limits observed packages to devices in the caller sites %j', async (allowedSiteIds) => {
    currentAuth = { scope: 'organization', orgId: CALLER_ORG_ID, allowedSiteIds, canAccessOrg: () => true };
    selectMock.mockReturnValue(selectRows([{ source: 'chocolatey', packageId: 'curated', vendor: 'Public', friendlyName: 'Curated' }]));
    selectDistinctMock.mockReturnValue(selectDistinctRows([]));
    const res = await appOptionsRoutes.request('/app-options');
    expect(res.status).toBe(200);
    const clauses = JSON.stringify(observedWhereMock().mock.calls[0][0]);
    expect(clauses).toContain('devices.orgId');
    if (allowedSiteIds.length) {
      expect(clauses).toContain('devices.siteId');
      expect(clauses).toContain('site-a');
    } else {
      expect(clauses).toContain('false');
    }
    // Curated catalog entries stay visible even when no device is in scope.
    expect(JSON.stringify(await res.json())).toContain('curated');
  });

  it('applies no site filter for an unrestricted organization user', async () => {
    currentAuth = { scope: 'organization', orgId: CALLER_ORG_ID, canAccessOrg: () => true };
    selectMock.mockReturnValue(selectRows([]));
    selectDistinctMock.mockReturnValue(selectDistinctRows([]));
    const res = await appOptionsRoutes.request('/app-options');
    expect(res.status).toBe(200);
    expect(JSON.stringify(observedWhereMock().mock.calls[0][0])).not.toContain('devices.siteId');
  });

  it('rejects a caller without devices:read', async () => {
    grantedPermission = null;

    const res = await appOptionsRoutes.request('/app-options');

    expect(res.status).toBe(403);
    expect(selectMock).not.toHaveBeenCalled();
    expect(selectDistinctMock).not.toHaveBeenCalled();
  });

  it('merges catalog and observed entries, with catalog metadata winning on dedup', async () => {
    selectMock.mockReturnValue(selectRows([
      { source: 'third_party', packageId: 'Mozilla.Firefox', vendor: 'Mozilla', displayName: 'Firefox' },
    ]));
    selectDistinctMock.mockReturnValue(selectDistinctRows([
      { source: 'third_party', packageId: 'mozilla.firefox', vendor: 'Mozilla Corp', displayName: 'Firefox 121 update' },
      { source: 'third_party', packageId: 'VideoLAN.VLC', vendor: 'VideoLAN', displayName: 'VLC update' },
    ]));

    const res = await appOptionsRoutes.request('/app-options');

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toHaveLength(2);
    const firefox = body.data.find((option: any) => option.packageId.toLowerCase() === 'mozilla.firefox');
    expect(firefox.displayName).toBe('Firefox');
    expect(firefox.inCatalog).toBe(true);
    expect(body.data.find((option: any) => option.packageId === 'VideoLAN.VLC').inCatalog).toBe(false);
  });

  it('dedupes custom and third_party entries as one app-rule bucket', async () => {
    selectMock.mockReturnValue(selectRows([
      { source: 'third_party', packageId: 'Mozilla.Firefox', vendor: 'Mozilla', displayName: 'Firefox' },
    ]));
    selectDistinctMock.mockReturnValue(selectDistinctRows([
      { source: 'custom', packageId: 'mozilla.firefox', vendor: 'Mozilla Corp', displayName: 'Firefox custom update' },
    ]));

    const res = await appOptionsRoutes.request('/app-options');

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toHaveLength(1);
    expect(body.data[0]).toEqual(expect.objectContaining({
      source: 'third_party',
      packageId: 'Mozilla.Firefox',
      displayName: 'Firefox',
      inCatalog: true,
    }));
  });

  it('offers observed Linux packages by bare name, one option across apt and yum (#9370)', async () => {
    selectMock.mockReturnValue(selectRows([]));
    selectDistinctMock.mockReturnValue(selectDistinctRows([
      { source: 'linux', packageId: 'apt:docker-ce', vendor: null, displayName: 'docker-ce' },
      { source: 'linux', packageId: 'yum:docker-ce', vendor: null, displayName: 'docker-ce' },
      { source: 'third_party', packageId: 'docker-ce', vendor: null, displayName: 'Docker CE (winget)' },
    ]));

    const res = await appOptionsRoutes.request('/app-options');

    expect(res.status).toBe(200);
    const body = await res.json();
    const linux = body.data.filter((option: any) => option.source === 'linux');
    expect(linux).toEqual([
      { source: 'linux', packageId: 'docker-ce', vendor: null, displayName: 'docker-ce', inCatalog: false },
    ]);
    // Same name from a third-party source stays its own option.
    expect(body.data.filter((option: any) => option.source === 'third_party')).toHaveLength(1);
    expect(observedWhereMock()).toHaveBeenCalledWith(expect.objectContaining({
      conditions: expect.arrayContaining([
        expect.objectContaining({ op: 'inArray', right: expect.arrayContaining(['third_party', 'custom', 'linux']) }),
      ]),
    }));
  });

  it('lists applications before Linux packages so OS packages cannot crowd them off the first page', async () => {
    selectMock.mockReturnValue(selectRows([]));
    selectDistinctMock.mockReturnValue(selectDistinctRows([
      { source: 'linux', packageId: 'apt:adduser', vendor: null, displayName: 'adduser' },
      { source: 'third_party', packageId: 'Zoom.Zoom', vendor: 'Zoom', displayName: 'Zoom' },
    ]));

    const res = await appOptionsRoutes.request('/app-options?limit=1');

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.map((option: any) => option.packageId)).toEqual(['Zoom.Zoom']);
  });

  it('filters by search across name, vendor, and packageId', async () => {
    selectMock.mockReturnValue(selectRows([
      { source: 'third_party', packageId: 'Mozilla.Firefox', vendor: 'Mozilla', displayName: 'Firefox' },
      { source: 'third_party', packageId: 'VideoLAN.VLC', vendor: 'VideoLAN', displayName: 'VLC' },
    ]));
    selectDistinctMock.mockReturnValue(selectDistinctRows([]));

    const res = await appOptionsRoutes.request('/app-options?search=videolan');

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toHaveLength(1);
    expect(body.data[0].packageId).toBe('VideoLAN.VLC');
  });

  it('rejects inaccessible orgId with 403', async () => {
    const res = await appOptionsRoutes.request(`/app-options?orgId=${BLOCKED_ORG_ID}`);

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Access denied to this organization' });
    expect(selectMock).not.toHaveBeenCalled();
    expect(selectDistinctMock).not.toHaveBeenCalled();
  });

  it('applies org scoping and limit', async () => {
    selectMock.mockReturnValue(selectRows([
      { source: 'third_party', packageId: 'Mozilla.Firefox', vendor: 'Mozilla', displayName: 'Firefox' },
      { source: 'third_party', packageId: 'VideoLAN.VLC', vendor: 'VideoLAN', displayName: 'VLC' },
    ]));
    selectDistinctMock.mockReturnValue(selectDistinctRows([
      { source: 'third_party', packageId: 'Google.Chrome', vendor: 'Google', displayName: 'Chrome update' },
    ]));

    const res = await appOptionsRoutes.request('/app-options?orgId=11111111-1111-1111-1111-111111111111&limit=2');

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toHaveLength(2);
    expect(observedWhereMock()).toHaveBeenCalledWith(expect.objectContaining({
      op: 'and',
      conditions: expect.arrayContaining([
        expect.objectContaining({
          values: expect.arrayContaining(['devices.orgId', '11111111-1111-1111-1111-111111111111']),
        }),
      ]),
    }));
  });

  it('constrains observed query to the caller org for organization scope without orgId', async () => {
    currentAuth = {
      scope: 'organization',
      orgId: CALLER_ORG_ID,
      partnerId: null,
      canAccessOrg: (orgId: string) => orgId === CALLER_ORG_ID,
    };
    selectMock.mockReturnValue(selectRows([]));
    selectDistinctMock.mockReturnValue(selectDistinctRows([
      { source: 'third_party', packageId: 'Google.Chrome', vendor: 'Google', displayName: 'Chrome update' },
    ]));

    const res = await appOptionsRoutes.request('/app-options');

    expect(res.status).toBe(200);
    expect(observedWhereMock()).toHaveBeenCalledWith(expect.objectContaining({
      op: 'and',
      conditions: expect.arrayContaining([
        expect.objectContaining({
          values: expect.arrayContaining(['devices.orgId', CALLER_ORG_ID]),
        }),
      ]),
    }));
  });

  it('returns 403 for organization scope with no org context instead of running unscoped', async () => {
    currentAuth = {
      scope: 'organization',
      orgId: null,
      partnerId: null,
      canAccessOrg: () => false,
    };

    const res = await appOptionsRoutes.request('/app-options');

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Organization context required' });
    expect(selectMock).not.toHaveBeenCalled();
    expect(selectDistinctMock).not.toHaveBeenCalled();
  });

  it('constrains observed query to partner orgs for partner scope without orgId', async () => {
    currentAuth = {
      scope: 'partner',
      orgId: null,
      partnerId: CALLER_PARTNER_ID,
      canAccessOrg: (orgId: string) => orgId !== BLOCKED_ORG_ID,
    };
    selectMock.mockReturnValue(selectRows([]));
    selectDistinctMock.mockReturnValue(selectDistinctRows([]));

    const res = await appOptionsRoutes.request('/app-options');

    expect(res.status).toBe(200);
    expect(observedWhereMock()).toHaveBeenCalledWith(expect.objectContaining({
      op: 'and',
      conditions: expect.arrayContaining([
        expect.objectContaining({
          values: expect.arrayContaining(['devices.orgId', 'organizations.partnerId', CALLER_PARTNER_ID]),
        }),
      ]),
    }));
  });

  it('returns 403 for partner scope with no partner context instead of running unscoped', async () => {
    currentAuth = {
      scope: 'partner',
      orgId: null,
      partnerId: null,
      canAccessOrg: () => false,
    };

    const res = await appOptionsRoutes.request('/app-options');

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Partner context required' });
    expect(selectMock).not.toHaveBeenCalled();
    expect(selectDistinctMock).not.toHaveBeenCalled();
  });

  it('runs the observed query unconstrained for system scope without orgId', async () => {
    currentAuth = systemAuth();
    selectMock.mockReturnValue(selectRows([]));
    selectDistinctMock.mockReturnValue(selectDistinctRows([]));

    const res = await appOptionsRoutes.request('/app-options');

    expect(res.status).toBe(200);
    const whereMock = observedWhereMock();
    expect(whereMock).toHaveBeenCalledTimes(1);
    const whereArg = whereMock.mock.calls[0][0];
    expect(whereArg.op).toBe('and');
    // Only the package-id + source conditions — no tenant condition.
    expect(whereArg.conditions).toHaveLength(2);
    expect(JSON.stringify(whereArg.conditions)).not.toContain('devices.orgId');
  });

  it('returns 403 for an unknown scope instead of running unscoped', async () => {
    currentAuth = {
      scope: 'something-else',
      orgId: null,
      partnerId: null,
      canAccessOrg: () => true,
    };

    const res = await appOptionsRoutes.request('/app-options');

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Insufficient permissions' });
    expect(selectMock).not.toHaveBeenCalled();
    expect(selectDistinctMock).not.toHaveBeenCalled();
  });
});
