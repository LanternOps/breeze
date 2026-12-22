/**
 * #13138: `POST /reports/:id/generate` on a definition scoped to device groups
 * checks the groups against the effective execution scope BEFORE a run row is
 * written. A deleted or unreadable group is 409 `report_group_unavailable`,
 * with no run, no audit and no generation.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const ORG_ID = '22222222-2222-4222-8222-222222222222';
const REPORT_ID = '44444444-4444-4444-8444-444444444444';
const USER_ID = '11111111-1111-4111-8111-111111111111';
const GROUP_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const SITE_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

const state = vi.hoisted(() => ({ report: null as unknown, liveScope: null as unknown }));

vi.mock('../../middleware/auth', () => ({
  authMiddleware: async (c: any, next: () => Promise<void>) => {
    c.set('auth', {
      user: { id: USER_ID, email: 'tech@example.com' },
      scope: 'organization',
      orgId: ORG_ID,
      partnerId: null,
      accessibleOrgIds: [ORG_ID],
      canAccessOrg: (orgId: string) => orgId === ORG_ID,
    });
    await next();
  },
  requireScope: () => async (_c: unknown, next: () => Promise<void>) => next(),
  requirePermission: () => async (_c: unknown, next: () => Promise<void>) => next(),
}));

const dbMock = vi.hoisted(() => ({
  insert: vi.fn(() => ({ values: vi.fn(() => ({ returning: vi.fn(async () => [{ id: 'run-1' }]) })) })),
  update: vi.fn(() => ({ set: vi.fn(() => ({ where: vi.fn(async () => undefined) })) })),
}));
vi.mock('../../db', () => ({
  db: dbMock,
  withDbTransaction: vi.fn(async (fn: () => unknown) => fn()),
}));

vi.mock('../../services/reportGenerationService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/reportGenerationService')>();
  return {
    ...actual,
    generateReport: vi.fn(async () => ({ rows: [], rowCount: 0 })),
    previousBaselineFor: vi.fn(async () => undefined),
  };
});

vi.mock('../../services/reportDeviceGroups', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/reportDeviceGroups')>();
  return { ...actual, resolveReportDeviceGroups: vi.fn() };
});

vi.mock('../../services/auditEvents', () => ({ writeRouteAudit: vi.fn() }));

vi.mock('./helpers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./helpers')>();
  return {
    ...actual,
    getReportWithOrgCheck: vi.fn(async () => state.report),
    isPortalSelfServiceLocked: vi.fn(async () => false),
    isSystemManagedReportDefinition: vi.fn(() => false),
  };
});

vi.mock('../../services/siteScope', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/siteScope')>();
  return {
    ...actual,
    decodeSiteScope: vi.fn(() => ({ version: 1, kind: 'unrestricted', orgId: ORG_ID })),
    resolveRequestReportAuthority: vi.fn(async () => ({
      ok: true,
      authority: {
        principalKind: 'user',
        scope: state.liveScope,
        principalUserId: USER_ID,
        capturedAt: new Date(),
        fingerprint: actual.siteScopeFingerprint(state.liveScope as never),
      },
    })),
  };
});

vi.mock('../../services/reportScope', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/reportScope')>();
  return { ...actual, reportScopeFromAuthority: vi.fn(async () => ({ kind: 'organization', orgId: ORG_ID })) };
});

import { runsRoutes } from './runs';
import { generateReport } from '../../services/reportGenerationService';
import { resolveReportDeviceGroups } from '../../services/reportDeviceGroups';
import { ReportDeviceGroupUnavailableError } from '../../services/reportErrors';
import { writeRouteAudit } from '../../services/auditEvents';

function generate() {
  const app = new Hono();
  app.route('/reports', runsRoutes);
  return app.request(`/reports/${REPORT_ID}/generate`, { method: 'POST' });
}

beforeEach(() => {
  vi.clearAllMocks();
  state.report = {
    id: REPORT_ID,
    orgId: ORG_ID,
    partnerId: null,
    owner: { orgId: ORG_ID },
    name: 'Kiosk inventory',
    type: 'device_inventory',
    schedule: 'weekly',
    config: { filters: { groupIds: [GROUP_ID] } },
  };
  state.liveScope = { version: 1, kind: 'restricted', orgId: ORG_ID, siteIds: [SITE_A] };
});

describe('POST /reports/:id/generate with filters.groupIds (#13138)', () => {
  it('generate with a deleted group is 409 and writes no run', async () => {
    vi.mocked(resolveReportDeviceGroups).mockRejectedValue(new ReportDeviceGroupUnavailableError());
    const res = await generate();
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: 'report_group_unavailable',
      message: 'A device group this report uses is no longer available to you. Choose another group or remove it.',
    });
    // Checked against the EFFECTIVE scope (stored intersected with live).
    expect(resolveReportDeviceGroups).toHaveBeenCalledWith(
      ORG_ID,
      [GROUP_ID],
      { version: 1, kind: 'restricted', orgId: ORG_ID, siteIds: [SITE_A] },
    );
    expect(dbMock.insert).not.toHaveBeenCalled();
    expect(writeRouteAudit).not.toHaveBeenCalled();
    expect(generateReport).not.toHaveBeenCalled();
  });

  it('available groups proceed to the run', async () => {
    vi.mocked(resolveReportDeviceGroups).mockResolvedValue([]);
    const res = await generate();
    expect(res.status).toBe(200);
    expect(dbMock.insert).toHaveBeenCalledTimes(1);
    expect(generateReport).toHaveBeenCalledTimes(1);
  });

  it('a definition with no groups never reads groups', async () => {
    state.report = { ...(state.report as object), config: {} };
    const res = await generate();
    expect(res.status).toBe(200);
    expect(resolveReportDeviceGroups).not.toHaveBeenCalled();
  });
});
