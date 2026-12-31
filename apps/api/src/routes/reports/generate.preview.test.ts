/**
 * #15373: `POST /reports/generate` with `previewRows`. The report is made in
 * full by the same path; the answer then holds its first rows and the counts of
 * the whole report. Without `previewRows` the answer is what it always was.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const PARTNER_ID = '33333333-3333-4333-8333-333333333333';
const USER_ID = '44444444-4444-4444-8444-444444444444';

const state = vi.hoisted(() => ({
  auth: null as unknown,
  orgAuthority: null as unknown,
  partnerAuthority: null as unknown,
  /** `resource:action` pairs the caller holds. */
  granted: new Set<string>(),
}));

vi.mock('../../middleware/auth', () => ({
  authMiddleware: async (c: any, next: () => Promise<void>) => {
    c.set('auth', state.auth);
    await next();
  },
  requireScope: () => async (_c: unknown, next: () => Promise<void>) => next(),
  requirePermission: (resource: string, action: string) => async (c: any, next: () => Promise<void>) => {
    if (!state.granted.has(`${resource}:${action}`)) return c.json({ error: 'Permission denied' }, 403);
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
  return {
    ...actual,
    resolveRequestReportAuthority: vi.fn(async () => state.orgAuthority),
    resolveRequestPartnerReportAuthority: vi.fn(async () => state.partnerAuthority),
  };
});

vi.mock('../../services/reportScope', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/reportScope')>();
  return {
    ...actual,
    reportScopeFromAuthority: vi.fn(async () => ({ kind: 'partner', partnerId: PARTNER_ID, orgIds: [ORG_A, ORG_B] })),
  };
});

import { generateRoutes } from './generate';
import { generateReport } from '../../services/reportGenerationService';
import { ReportTooManyRowsError } from '../../services/reportErrors';
import { writeRouteAudit } from '../../services/auditEvents';
import { partnerWideScope, siteScopeFingerprint } from '../../services/siteScope';

const NOW = '2026-12-27T10:00:00.000Z';

function post(body: Record<string, unknown>) {
  const app = new Hono();
  app.route('/reports', generateRoutes);
  return app.request('/reports/generate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

/** A result with every kind of key a generator returns beside its rows. */
function wholeReport() {
  return {
    rows: Array.from({ length: 7 }, (_, i) => ({ title: `Alert ${i + 1}`, severity: i < 3 ? 'critical' : 'low' })),
    rowCount: 7,
    summary: { total: 7, bySeverity: { critical: 3, low: 4 } },
    generatedAt: '2026-12-27T09:59:59.000Z',
  };
}

function lastAudit() {
  return JSON.stringify(vi.mocked(writeRouteAudit).mock.lastCall?.[1]);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(NOW) });
  state.granted = new Set(['reports:export']);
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
  vi.mocked(generateReport).mockImplementation(async () => wholeReport());
});

afterEach(() => {
  vi.useRealTimers();
});

describe('POST /reports/generate with previewRows (#15373)', () => {
  it('returns the first rows, rowCount and rowCountBeforeFilter', async () => {
    const res = await post({ type: 'alert_summary', previewRows: 5 });
    expect(res.status).toBe(200);
    const whole = wholeReport();
    expect(await res.json()).toEqual({
      type: 'alert_summary',
      format: 'csv',
      generatedAt: NOW,
      // The summary still describes the whole report, not the rows shown.
      data: { ...whole, rows: whole.rows.slice(0, 5), rowCount: 7, rowCountBeforeFilter: 7 },
    });
  });

  it('returns every row when the report has fewer than asked for', async () => {
    const res = await post({ type: 'alert_summary', previewRows: 50 });
    expect((await res.json()).data).toEqual({ ...wholeReport(), rowCountBeforeFilter: 7 });
  });

  it('answers an empty report with two zeros', async () => {
    vi.mocked(generateReport).mockResolvedValue({ rows: [], rowCount: 0 });
    const res = await post({ type: 'alert_summary', previewRows: 5 });
    expect((await res.json()).data).toEqual({ rows: [], rowCount: 0, rowCountBeforeFilter: 0 });
  });

  it('answers a report that has no rows with an empty list, and keeps its summary', async () => {
    vi.mocked(generateReport).mockResolvedValue({ summary: { devices: 3 } });
    const res = await post({ type: 'executive_summary', previewRows: 5 });
    expect((await res.json()).data).toEqual({ rows: [], rowCount: 0, rowCountBeforeFilter: 0, summary: { devices: 3 } });
  });

  it('without previewRows the answer is unchanged', async () => {
    const res = await post({ type: 'alert_summary', format: 'pdf' });
    expect(res.status).toBe(200);
    // The whole body as text: no key added, dropped or moved.
    expect(await res.text()).toBe(
      '{"type":"alert_summary","format":"pdf","generatedAt":"2026-12-27T10:00:00.000Z","data":{"rows":['
      + '{"title":"Alert 1","severity":"critical"},{"title":"Alert 2","severity":"critical"},'
      + '{"title":"Alert 3","severity":"critical"},{"title":"Alert 4","severity":"low"},'
      + '{"title":"Alert 5","severity":"low"},{"title":"Alert 6","severity":"low"},'
      + '{"title":"Alert 7","severity":"low"}],"rowCount":7,'
      + '"summary":{"total":7,"bySeverity":{"critical":3,"low":4}},"generatedAt":"2026-12-27T09:59:59.000Z"}}',
    );
    expect(lastAudit()).toBe(
      `{"orgId":"${ORG_A}","action":"report.generate.adhoc","resourceType":"report",`
      + '"details":{"type":"alert_summary","format":"pdf"}}',
    );
  });

  it('never passes a rowLimit', async () => {
    await post({ type: 'software_inventory', previewRows: 5 });
    await post({ type: 'software_inventory' });
    const [preview, whole] = vi.mocked(generateReport).mock.calls;
    expect(preview?.[4]).toStrictEqual({ origin: 'on_demand' });
    // Type, scope, config and options: the preview makes the same report.
    expect(preview).toEqual(whole);
  });

  it('a report with too many rows is refused in the preview with the same words', async () => {
    const refusal = new ReportTooManyRowsError(300_000);
    vi.mocked(generateReport).mockRejectedValue(refusal);
    const preview = await post({ type: 'software_inventory', previewRows: 5 });
    const whole = await post({ type: 'software_inventory' });
    expect(preview.status).toBe(409);
    expect(whole.status).toBe(409);
    const body = await preview.text();
    expect(JSON.parse(body)).toEqual({ error: refusal.message, code: 'report_too_many_rows' });
    expect(body).toBe(await whole.text());
    expect(writeRouteAudit).not.toHaveBeenCalled();
  });

  it('needs the export permission', async () => {
    state.granted = new Set(['reports:read', 'reports:write']);
    const res = await post({ type: 'alert_summary', previewRows: 5 });
    expect(res.status).toBe(403);
    expect(generateReport).not.toHaveBeenCalled();
  });

  it('the audit record says preview: true', async () => {
    await post({ type: 'alert_summary', previewRows: 5 });
    expect(vi.mocked(writeRouteAudit).mock.lastCall?.[1]).toStrictEqual({
      orgId: ORG_A,
      action: 'report.generate.adhoc',
      resourceType: 'report',
      details: { type: 'alert_summary', format: 'csv', preview: true },
    });
  });

  it('a partner-wide preview has the same answer and keeps the partner in its audit record', async () => {
    const scope = partnerWideScope(PARTNER_ID);
    state.partnerAuthority = {
      ok: true,
      authority: { principalKind: 'user', scope, principalUserId: USER_ID, capturedAt: new Date(), fingerprint: siteScopeFingerprint(scope) },
    };
    state.auth = {
      user: { id: USER_ID, email: 'tech@example.com' },
      scope: 'partner',
      orgId: null,
      partnerId: PARTNER_ID,
      partnerOrgAccess: 'all',
      accessibleOrgIds: [ORG_A, ORG_B],
      canAccessOrg: () => true,
    };
    const body = { type: 'ar_aging', ownerScope: 'partner' };
    const details = `"type":"ar_aging","format":"csv","ownerScope":"partner","partnerId":"${PARTNER_ID}"`;
    const audit = (extra: string) =>
      `{"orgId":null,"action":"report.generate.adhoc","resourceType":"report","details":{${details}${extra}}}`;

    const whole = await post(body);
    expect((await whole.json()).data).toStrictEqual(wholeReport());
    expect(lastAudit()).toBe(audit(''));

    const preview = await post({ ...body, previewRows: 2 });
    expect((await preview.json()).data).toEqual({
      ...wholeReport(), rows: wholeReport().rows.slice(0, 2), rowCountBeforeFilter: 7,
    });
    expect(lastAudit()).toBe(audit(',"preview":true'));
  });
});
