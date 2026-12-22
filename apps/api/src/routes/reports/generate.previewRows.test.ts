/**
 * Report builder wave 2: `previewRows` on `POST /reports/generate`. The report
 * is generated in full by the same call; the answer holds its first rows and
 * how many rows there are. Without it the answer and the audit are unchanged.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const ORG_A = '11111111-1111-4111-8111-111111111111';
const PARTNER_ID = '33333333-3333-4333-8333-333333333333';
const USER_ID = '44444444-4444-4444-8444-444444444444';

const state = vi.hoisted(() => ({
  auth: null as unknown,
  orgAuthority: null as unknown,
  partnerAuthority: null as unknown,
}));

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

vi.mock('../../services/reportScope', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/reportScope')>();
  return {
    ...actual,
    reportScopeFromAuthority: vi.fn(async () => ({ kind: 'partner', partnerId: PARTNER_ID, orgIds: [ORG_A] })),
  };
});

vi.mock('../../services/partnerWideAccess', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/partnerWideAccess')>();
  return { ...actual, canManagePartnerWidePolicies: () => true };
});

vi.mock('../../services/auditEvents', () => ({ writeRouteAudit: vi.fn() }));

vi.mock('../../services/siteScope', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/siteScope')>();
  return {
    ...actual,
    resolveRequestReportAuthority: vi.fn(async () => state.orgAuthority),
    resolveRequestPartnerReportAuthority: vi.fn(async () => state.partnerAuthority),
  };
});

import { generateRoutes } from './generate';
import { generateReport } from '../../services/reportGenerationService';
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

const rows = (count: number) => Array.from({ length: count }, (_, i) => ({ hostname: `pc-${i + 1}` }));
const auditDetails = () => vi.mocked(writeRouteAudit).mock.calls[0]![1].details;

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
  state.partnerAuthority = { ok: true, authority: { principalKind: 'user', principalUserId: USER_ID } };
});

describe('POST /reports/generate with previewRows', () => {
  it('answers the first rows and the row count of the full report', async () => {
    vi.mocked(generateReport).mockResolvedValue({ rows: rows(37), rowCount: 37, summary: { total: 37 } } as never);
    const res = await post({ type: 'device_inventory', config: {}, previewRows: 5 });
    expect(res.status).toBe(200);
    expect((await res.json()).data).toEqual({ rows: rows(5), rowCount: 37, summary: { total: 37 } });
  });

  it('counts the rows itself when the report does not say how many it has', async () => {
    vi.mocked(generateReport).mockResolvedValue({ rows: rows(8) } as never);
    const res = await post({ type: 'performance', config: {}, previewRows: 5 });
    expect((await res.json()).data).toEqual({ rows: rows(5), rowCount: 8 });
  });

  it('generates by the same call as a full report, plus previewRows as the row limit', async () => {
    vi.mocked(generateReport).mockResolvedValue({ rows: rows(3), rowCount: 3 } as never);
    const config = { filters: { severity: ['critical'] }, dateRange: { preset: 'last_7_days' } };
    await post({ type: 'alert_summary', config });
    await post({ type: 'alert_summary', config, previewRows: 5 });
    const [full, preview] = vi.mocked(generateReport).mock.calls;
    expect(preview!.slice(0, 3)).toEqual(full!.slice(0, 3));
    expect(full![4]).toEqual({ origin: 'on_demand' });
    expect(preview![4]).toEqual({ origin: 'on_demand', rowLimit: 5 });
    expect(preview).toHaveLength(full!.length);
  });

  it('keeps the total of a generator that read only the first rows', async () => {
    vi.mocked(generateReport).mockResolvedValue({ rows: rows(5), rowCount: 300_001 } as never);
    const res = await post({ type: 'software_inventory', config: {}, previewRows: 5 });
    expect((await res.json()).data).toEqual({ rows: rows(5), rowCount: 300_001 });
  });

  it('leaves a report without rows alone', async () => {
    vi.mocked(generateReport).mockResolvedValue({ summary: { devices: 4 } } as never);
    const res = await post({ type: 'executive_summary', config: {}, previewRows: 5 });
    expect((await res.json()).data).toEqual({ summary: { devices: 4 } });
  });

  it.each([0, 51, 2.5, '5', -1])('refuses previewRows %s before generation', async (previewRows) => {
    const res = await post({ type: 'device_inventory', config: {}, previewRows });
    expect(res.status).toBe(400);
    expect(generateReport).not.toHaveBeenCalled();
    expect(writeRouteAudit).not.toHaveBeenCalled();
  });

  it.each([1, 50])('takes previewRows %s', async (previewRows) => {
    vi.mocked(generateReport).mockResolvedValue({ rows: rows(60), rowCount: 60 } as never);
    const res = await post({ type: 'device_inventory', config: {}, previewRows });
    expect(res.status).toBe(200);
    expect((await res.json()).data.rows).toHaveLength(previewRows);
  });

  it('says in the audit record that it was a preview', async () => {
    vi.mocked(generateReport).mockResolvedValue({ rows: rows(1), rowCount: 1 } as never);
    await post({ type: 'device_inventory', config: {}, previewRows: 5 });
    expect(auditDetails()).toEqual({ type: 'device_inventory', format: 'csv', preview: true });
  });

  it('says so for a partner-wide preview too, and cuts its rows', async () => {
    state.auth = { ...(state.auth as object), scope: 'partner', orgId: null };
    vi.mocked(generateReport).mockResolvedValue({ rows: rows(9), rowCount: 9 } as never);
    const res = await post({ ownerScope: 'partner', type: 'ar_aging', config: {}, previewRows: 5 });
    expect(res.status).toBe(200);
    expect((await res.json()).data).toEqual({ rows: rows(5), rowCount: 9 });
    expect(auditDetails()).toEqual({
      type: 'ar_aging', format: 'csv', ownerScope: 'partner', partnerId: PARTNER_ID, preview: true,
    });
  });

  it('without previewRows the whole report comes back and the audit record is as before', async () => {
    vi.mocked(generateReport).mockResolvedValue({ rows: rows(60), rowCount: 60 } as never);
    const res = await post({ type: 'device_inventory', config: {} });
    expect((await res.json()).data).toEqual({ rows: rows(60), rowCount: 60 });
    expect(auditDetails()).toEqual({ type: 'device_inventory', format: 'csv' });
  });
});
