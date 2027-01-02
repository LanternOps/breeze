import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

/**
 * #13138: create and PUT of a definition scoped to device groups run the
 * caller's own group-read check (`assertReportGroupsReadableByCaller`) after
 * the authority and before the write. The db stub is the positional row queue
 * of core.partnerOwned.test.ts.
 */
const ORG_ID = '22222222-2222-4222-8222-222222222222';
const PARTNER_ID = '33333333-3333-4333-8333-333333333333';
const REPORT_ID = '44444444-4444-4444-8444-444444444444';
const USER_ID = '11111111-1111-4111-8111-111111111111';
const CAPTURED_AT = new Date('2026-09-21T12:00:00.000Z');
const ALL_PERMISSIONS = [{ resource: '*', action: '*' }];

const state = vi.hoisted(() => ({
  auth: null as unknown,
  permissions: null as unknown,
  orgAuthority: null as unknown,
  partnerAuthority: null as unknown,
  authorityMap: new Map<string, unknown>(),
  rows: [] as Array<Record<string, unknown> | null>,
  wheres: [] as unknown[],
  projections: [] as Array<Record<string, unknown> | undefined>,
  inserts: [] as Array<{ values: Record<string, unknown> }>,
  updates: [] as Array<{ set: Record<string, unknown>; where: unknown }>,
  deletes: [] as Array<{ where: unknown }>,
  mfaSatisfied: true,
  lockedChildSelects: 0,
}));

vi.mock('../../middleware/auth', () => ({
  authMiddleware: async (c: any, next: () => Promise<void>) => {
    c.set('auth', state.auth);
    await next();
  },
  requireScope: () => async (_c: unknown, next: () => Promise<void>) => next(),
  // The real requirePermission is what populates `permissions` (auth.ts:919).
  requirePermission: () => async (c: any, next: () => Promise<void>) => {
    c.set('permissions', state.permissions);
    await next();
  },
  requireMfa: () => async (_c: unknown, next: () => Promise<void>) => next(),
  hasSatisfiedMfa: () => state.mfaSatisfied,
}));

vi.mock('../../db', () => {
  const select = vi.fn((projection?: Record<string, unknown>) => {
    state.projections.push(projection);
    const next = state.rows.shift();
    const rows = next === null || next === undefined ? [] : [next];
    const projected = projection
      ? rows.map((source) => Object.fromEntries(Object.keys(projection).map((k) => [k, source[k]])))
      : rows;
    const chain: Record<string, unknown> = {
      then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
        Promise.resolve(projected).then(resolve, reject),
    };
    for (const method of ['from', 'innerJoin', 'leftJoin', 'orderBy', 'offset', 'limit']) {
      chain[method] = vi.fn(() => chain);
    }
    chain.for = vi.fn(() => {
      state.lockedChildSelects += 1;
      return chain;
    });
    chain.where = vi.fn((condition: unknown) => {
      state.wheres.push(condition);
      return chain;
    });
    return chain;
  });

  const insert = vi.fn(() => {
    const entry = { values: {} as Record<string, unknown> };
    const chain: Record<string, unknown> = {};
    chain.values = vi.fn((values: Record<string, unknown>) => {
      entry.values = values;
      state.inserts.push(entry);
      return chain;
    });
    chain.onConflictDoNothing = vi.fn(() => chain);
    chain.returning = vi.fn(async () => [{ id: REPORT_ID, ...entry.values }]);
    return chain;
  });

  const update = vi.fn(() => {
    const entry = { set: {} as Record<string, unknown>, where: undefined as unknown };
    const chain: Record<string, unknown> = {};
    chain.set = vi.fn((set: Record<string, unknown>) => {
      entry.set = set;
      return chain;
    });
    chain.where = vi.fn((where: unknown) => {
      entry.where = where;
      state.updates.push(entry);
      return chain;
    });
    chain.returning = vi.fn(async () => [{ id: REPORT_ID, orgId: null, partnerId: PARTNER_ID, name: 'x', ...entry.set }]);
    return chain;
  });

  const del = vi.fn(() => {
    const entry = { where: undefined as unknown };
    const chain: Record<string, unknown> = {};
    chain.where = vi.fn((where: unknown) => {
      entry.where = where;
      state.deletes.push(entry);
      return chain;
    });
    chain.returning = vi.fn(async () => [{ id: REPORT_ID, orgId: null, partnerId: PARTNER_ID, name: 'x' }]);
    return chain;
  });

  const handle = { select, insert, update, delete: del };
  return {
    db: {
      ...handle,
      transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(handle)),
    },
    runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
    withSystemDbAccessContext: vi.fn(async (fn: () => unknown) => fn()),
    withDbTransaction: (fn: () => Promise<unknown>) => fn(),
  };
});

vi.mock('../../services/reportGenerationService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/reportGenerationService')>();
  return {
    ...actual,
    generateReport: vi.fn(async () => ({ rows: [] })),
    previousBaselineFor: vi.fn(async () => undefined),
  };
});

// The partner org list is resolved by reportScope.ts against the DB; this
// suite's row queue is positional, so the scope is stubbed here and the real
// resolver is covered by reportScope.test.ts + generate.businessScope.test.ts.
vi.mock('../../services/reportScope', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/reportScope')>();
  return {
    ...actual,
    reportScopeFromAuthority: vi.fn(async (owner: { orgId?: string; partnerId?: string }) =>
      owner.partnerId !== undefined
        ? { kind: 'partner', partnerId: owner.partnerId, orgIds: [ORG_ID] }
        : { kind: 'organization', orgId: owner.orgId }),
  };
});

vi.mock('../../services/sensitiveReadAudit', () => ({ auditSensitiveRead: vi.fn() }));
vi.mock('../../services/auditEvents', () => ({ writeRouteAudit: vi.fn() }));

vi.mock('../../services/siteScope', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/siteScope')>();
  return {
    ...actual,
    resolveRequestReportAuthority: vi.fn(async () => state.orgAuthority),
    resolveRequestReportAuthorityMap: vi.fn(async () => state.authorityMap),
    resolveRequestPartnerReportAuthority: vi.fn(async () => state.partnerAuthority),
  };
});

const seriesStore = vi.hoisted(() => ({
  detachSeriesChild: vi.fn(async () => ({
    row: { id: '44444444-4444-4444-8444-444444444444', name: 'Monthly summary' },
    recipients: { added: 1, removedDropped: 0 },
  })),
}));
vi.mock('../../services/reportSeries/store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/reportSeries/store')>();
  return { ...actual, detachSeriesChild: seriesStore.detachSeriesChild };
});

// #13138: the caller's own group-read check on the save path.
vi.mock('../../services/reportDeviceGroups', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/reportDeviceGroups')>();
  return { ...actual, assertReportGroupsReadableByCaller: vi.fn(async () => undefined) };
});

import { coreRoutes } from './core';
import { siteScopeFingerprint } from '../../services/siteScope';
import { assertReportGroupsReadableByCaller } from '../../services/reportDeviceGroups';
import { ReportDeviceGroupUnavailableError } from '../../services/reportErrors';

const GROUP_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const JSON_HEADERS = { 'Content-Type': 'application/json' } as const;
const UNAVAILABLE = {
  error: 'report_group_unavailable',
  message: 'A device group this report uses is no longer available to you. Choose another group or remove it.',
};

function app(): Hono {
  const instance = new Hono();
  instance.route('/reports', coreRoutes);
  return instance;
}

function orgAuth() {
  return {
    user: { id: USER_ID, email: 'tech@example.com' },
    scope: 'organization',
    orgId: ORG_ID,
    partnerId: PARTNER_ID,
    accessibleOrgIds: [ORG_ID],
    canAccessOrg: (orgId: string) => orgId === ORG_ID,
  };
}

function orgAuthorityResult() {
  const scope = { version: 1 as const, kind: 'unrestricted' as const, orgId: ORG_ID };
  return {
    ok: true,
    authority: { principalKind: 'user', scope, principalUserId: USER_ID, capturedAt: CAPTURED_AT, fingerprint: siteScopeFingerprint(scope) },
  };
}

function orgOwnedRow(overrides: Record<string, unknown> = {}) {
  return {
    id: REPORT_ID,
    orgId: ORG_ID,
    partnerId: null,
    name: 'Kiosk inventory',
    type: 'device_inventory',
    config: {},
    schedule: 'monthly',
    format: 'pdf',
    createdBy: USER_ID,
    executionScopeVersion: 1,
    executionScopeKind: 'unrestricted',
    executionScopeSiteIds: null,
    executionScopeUserId: USER_ID,
    executionScopeFingerprint: siteScopeFingerprint({ version: 1, kind: 'unrestricted', orgId: ORG_ID }),
    executionScopeCapturedAt: CAPTURED_AT,
    executionScopePrincipalKind: 'user',
    portalSelfService: false,
    ...overrides,
  };
}

const scopedConfig = { filters: { groupIds: [GROUP_ID] } };

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(assertReportGroupsReadableByCaller).mockReset();
  vi.mocked(assertReportGroupsReadableByCaller).mockResolvedValue(undefined);
  state.auth = orgAuth();
  state.permissions = { permissions: ALL_PERMISSIONS, allowedSiteIds: undefined };
  state.orgAuthority = orgAuthorityResult();
  state.rows = [];
  state.inserts = [];
  state.updates = [];
  state.mfaSatisfied = true;
});

describe('device groups on the save path (#13138)', () => {
  it('create and PUT with an unreadable group are 400 report_group_unavailable', async () => {
    vi.mocked(assertReportGroupsReadableByCaller).mockRejectedValue(new ReportDeviceGroupUnavailableError());

    const created = await app().request('/reports', {
      method: 'POST', headers: JSON_HEADERS,
      body: JSON.stringify({ name: 'Kiosk inventory', type: 'device_inventory', config: scopedConfig }),
    });
    expect(created.status).toBe(400);
    expect(await created.json()).toEqual(UNAVAILABLE);
    expect(state.inserts).toHaveLength(0);
    expect(assertReportGroupsReadableByCaller).toHaveBeenLastCalledWith(
      ORG_ID, [GROUP_ID], expect.objectContaining({ orgId: ORG_ID }), state.permissions, undefined,
    );

    state.rows = [orgOwnedRow(), orgOwnedRow(), orgOwnedRow()];
    const updated = await app().request(`/reports/${REPORT_ID}`, {
      method: 'PUT', headers: JSON_HEADERS, body: JSON.stringify({ config: scopedConfig }),
    });
    expect(updated.status).toBe(400);
    expect(await updated.json()).toEqual(UNAVAILABLE);
    expect(state.updates).toHaveLength(0);
    expect(assertReportGroupsReadableByCaller).toHaveBeenLastCalledWith(
      ORG_ID, [GROUP_ID], expect.objectContaining({ orgId: ORG_ID }), state.permissions, expect.anything(),
    );
  });

  it('create and PUT with readable groups save them', async () => {
    const created = await app().request('/reports', {
      method: 'POST', headers: JSON_HEADERS,
      body: JSON.stringify({ name: 'Kiosk inventory', type: 'device_inventory', config: scopedConfig }),
    });
    expect(created.status).toBe(201);
    expect(state.inserts[0]!.values.config).toEqual(scopedConfig);

    state.rows = [orgOwnedRow(), orgOwnedRow(), orgOwnedRow()];
    const updated = await app().request(`/reports/${REPORT_ID}`, {
      method: 'PUT', headers: JSON_HEADERS, body: JSON.stringify({ config: scopedConfig }),
    });
    expect(updated.status).toBe(200);
    expect(state.updates[0]!.set.config).toEqual(scopedConfig);
  });

  it('a config with no groups never runs the group check', async () => {
    const created = await app().request('/reports', {
      method: 'POST', headers: JSON_HEADERS,
      body: JSON.stringify({ name: 'Inventory', type: 'device_inventory', config: {} }),
    });
    expect(created.status).toBe(201);
    state.rows = [orgOwnedRow(), orgOwnedRow(), orgOwnedRow()];
    const updated = await app().request(`/reports/${REPORT_ID}`, {
      method: 'PUT', headers: JSON_HEADERS, body: JSON.stringify({ name: 'Renamed' }),
    });
    expect(updated.status).toBe(200);
    expect(assertReportGroupsReadableByCaller).not.toHaveBeenCalled();
  });
});
