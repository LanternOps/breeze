/**
 * #13138: ad-hoc `POST /reports/generate` with `filters.groupIds`. The
 * dispatcher resolves the groups before any generator runs
 * (`reportGenerationService.deviceIds.test.ts`); this route answers its
 * refusal as 409 `report_group_unavailable` with the one user text, and a type
 * without device group scope is a 400 at the schema.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const ORG_A = '11111111-1111-4111-8111-111111111111';
const PARTNER_ID = '33333333-3333-4333-8333-333333333333';
const USER_ID = '44444444-4444-4444-8444-444444444444';
const FOREIGN_GROUP = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

const state = vi.hoisted(() => ({ auth: null as unknown, orgAuthority: null as unknown }));

vi.mock('../../middleware/auth', () => ({
  authMiddleware: async (c: any, next: () => Promise<void>) => {
    c.set('auth', state.auth);
    await next();
  },
  requireScope: () => async (_c: unknown, next: () => Promise<void>) => next(),
  requirePermission: () => async (c: any, next: () => Promise<void>) => {
    c.set('permissions', { permissions: [{ resource: '*', action: '*' }] });
    await next();
  },
}));

vi.mock('../../db', () => ({ db: {} }));

vi.mock('../../services/reportGenerationService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/reportGenerationService')>();
  return { ...actual, generateReport: vi.fn() };
});

vi.mock('../../services/auditEvents', () => ({ writeRouteAudit: vi.fn() }));

vi.mock('../../services/siteScope', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/siteScope')>();
  return { ...actual, resolveRequestReportAuthority: vi.fn(async () => state.orgAuthority) };
});

import { generateRoutes } from './generate';
import { generateReport, ReportDeviceGroupUnavailableError } from '../../services/reportGenerationService';
import { writeRouteAudit } from '../../services/auditEvents';
import { siteScopeFingerprint } from '../../services/siteScope';

function post(body: Record<string, unknown>) {
  const app = new Hono();
  app.route('/reports', generateRoutes);
  return app.request('/reports/generate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  state.auth = {
    user: { id: USER_ID, email: 'tech@example.com' },
    scope: 'organization',
    orgId: ORG_A,
    partnerId: PARTNER_ID,
    accessibleOrgIds: [ORG_A],
    canAccessOrg: (orgId: string) => orgId === ORG_A,
  };
  const scope = { version: 1 as const, kind: 'unrestricted' as const, orgId: ORG_A };
  state.orgAuthority = {
    ok: true,
    authority: { principalKind: 'user', scope, principalUserId: USER_ID, capturedAt: new Date(), fingerprint: siteScopeFingerprint(scope) },
  };
});

describe('POST /reports/generate with filters.groupIds (#13138)', () => {
  it('ad-hoc generate with a foreign group is 409', async () => {
    vi.mocked(generateReport).mockRejectedValue(new ReportDeviceGroupUnavailableError());
    const res = await post({ type: 'device_inventory', config: { filters: { groupIds: [FOREIGN_GROUP] } } });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: 'report_group_unavailable',
      message: 'A device group this report uses is no longer available to you. Choose another group or remove it.',
    });
    expect(generateReport).toHaveBeenCalledWith(
      'device_inventory',
      { kind: 'organization', orgId: ORG_A },
      { filters: { groupIds: [FOREIGN_GROUP] } },
      expect.objectContaining({ principalKind: 'user' }),
      { origin: 'on_demand' },
    );
    expect(writeRouteAudit).not.toHaveBeenCalled();
  });

  it('a type without device group scope is 400 naming filters.groupIds, before generation', async () => {
    const res = await post({ type: 'alert_summary', config: { filters: { groupIds: [FOREIGN_GROUP] } } });
    expect(res.status).toBe(400);
    expect(JSON.stringify(await res.json())).toContain('groupIds');
    expect(generateReport).not.toHaveBeenCalled();
  });

  it('passes the result through, deviceGroups included', async () => {
    const deviceGroups = [{ id: FOREIGN_GROUP, name: 'Kiosks', owner: 'organization', evaluationState: 'current', evaluatedAt: null, static: true }];
    vi.mocked(generateReport).mockResolvedValue({ rows: [], rowCount: 0, deviceGroups } as never);
    const res = await post({ type: 'device_inventory', config: { filters: { groupIds: [FOREIGN_GROUP] } } });
    expect(res.status).toBe(200);
    expect((await res.json()).data.deviceGroups).toEqual(deviceGroups);
  });
});
