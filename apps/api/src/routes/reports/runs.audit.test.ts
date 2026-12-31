import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import JSZip from 'jszip';

const {
  auditSensitiveReadMock,
  getReportRunMock,
  selectRows,
  rowsToCsvMock,
  rowsToXlsxMock,
  loadBrandingMock,
} = vi.hoisted(() => ({
  auditSensitiveReadMock: vi.fn(),
  getReportRunMock: vi.fn(),
  selectRows: [] as unknown[][],
  rowsToCsvMock: vi.fn((_type: unknown, rows: unknown[]) => `csv:${JSON.stringify(rows)}`),
  rowsToXlsxMock: vi.fn(),
  loadBrandingMock: vi.fn(),
}));

vi.mock('../../middleware/auth', () => ({
  authMiddleware: async (c: any, next: () => Promise<void>) => {
    c.set('auth', {
      user: {
        id: '11111111-1111-4111-8111-111111111111',
        email: 'reader@example.com',
      },
      scope: 'organization',
      orgId: '22222222-2222-4222-8222-222222222222',
      partnerId: null,
      accessibleOrgIds: ['22222222-2222-4222-8222-222222222222'],
      canAccessOrg: (orgId: string) => orgId === '22222222-2222-4222-8222-222222222222',
    });
    await next();
  },
  requireScope: () => async (_c: unknown, next: () => Promise<void>) => next(),
  requirePermission: () => async (_c: unknown, next: () => Promise<void>) => next(),
}));

vi.mock('../../db', () => ({
  db: {
    select: vi.fn(() => {
      const result = selectRows.shift() ?? [];
      const chain: Record<string, unknown> = {};
      for (const method of ['from', 'innerJoin', 'where', 'orderBy', 'offset']) {
        chain[method] = vi.fn(() => chain);
      }
      chain.limit = vi.fn(() => Promise.resolve(result));
      return chain;
    }),
    insert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
  },
}));

vi.mock('../../db/schema', () => ({
  reports: {
    id: 'reports.id',
    orgId: 'reports.orgId',
    type: 'reports.type',
    name: 'reports.name',
    format: 'reports.format',
  },
  reportRuns: {
    id: 'reportRuns.id',
    reportId: 'reportRuns.reportId',
    result: 'reportRuns.result',
    artifactId: 'reportRuns.artifactId',
  },
  // Execution plane W05 (#5716): runs.ts reaches artifactService for the
  // from-artifact attach route, and that module reads this table off the
  // barrel. Present so this partial schema mock stays loadable.
  aiRunArtifacts: {
    id: 'aiRunArtifacts.id',
    orgId: 'aiRunArtifacts.orgId',
    runId: 'aiRunArtifacts.runId',
    expiresAt: 'aiRunArtifacts.expiresAt',
  },
}));

vi.mock('drizzle-orm', () => ({
  and: (...conditions: unknown[]) => ({ conditions }),
  eq: (column: unknown, value: unknown) => ({ column, value }),
  sql: vi.fn(),
  desc: vi.fn(),
  inArray: vi.fn(),
}));

vi.mock('../../services/permissions', () => ({
  PERMISSIONS: {
    REPORTS_EXPORT: { resource: 'reports', action: 'export' },
    REPORTS_READ: { resource: 'reports', action: 'read' },
    REPORTS_WRITE: { resource: 'reports', action: 'write' },
  },
}));

vi.mock('../../services/reportGenerationService', () => ({
  generateReport: vi.fn(),
  previousBaselineFor: vi.fn(),
  assertReportExecutionPreflight: vi.fn(),
  UnexecutableReportScopeError: class extends Error {},
}));

// This suite proves audit-byte fidelity, not scope semantics — the site-scope
// authority layer is exercised by data.sitescope.test.ts, so stub it permissive.
vi.mock('../../services/siteScope', () => ({
  decodeSiteScope: vi.fn(() => ({ kind: 'unrestricted' })),
  intersectSiteScopes: vi.fn((a: unknown) => a),
  isSiteScopeSubset: vi.fn(() => true),
  persistedSiteScopeValues: vi.fn(() => ({})),
  reportRunMultiOrgScopeSqlPredicate: vi.fn(() => ({})),
  reportRunScopeSqlPredicate: vi.fn(() => ({})),
  resolveRequestReportAuthority: vi.fn(),
  resolveRequestReportAuthorityMap: vi.fn(),
  siteScopeFingerprint: vi.fn(() => 'fp'),
  unrestrictedReportRunScopeSqlPredicate: vi.fn(() => ({})),
}));

vi.mock('./helpers', () => ({
  getReportRunWithOrgCheck: getReportRunMock,
  getReportWithOrgCheck: vi.fn(),
  ensureOrgAccess: vi.fn(),
  getPagination: vi.fn(),
}));

vi.mock('@breeze/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@breeze/shared')>();
  // Real .xlsx writer by default so the Excel test inspects actual workbook bytes.
  rowsToXlsxMock.mockImplementation(actual.rowsToXlsx);
  return {
    ...actual,
    reportRunRowsToCsv: rowsToCsvMock,
    rowsToXlsx: rowsToXlsxMock,
  };
});

// #12048: the PDF download carries the run's org branding; the loader's RLS
// behaviour is proven in reportBrandingPartnerVisibility.integration.test.ts.
vi.mock('../../services/reportBranding', () => ({
  loadReportBrandingForOrg: loadBrandingMock,
}));

vi.mock('../../services/sensitiveReadAudit', () => ({
  auditSensitiveRead: auditSensitiveReadMock,
}));

import { runsRoutes } from './runs';

const RUN_ID = '33333333-3333-4333-8333-333333333333';
const ORG_ID = '22222222-2222-4222-8222-222222222222';

function app() {
  const instance = new Hono();
  instance.route('/reports', runsRoutes);
  return instance;
}

/** Access shape returned by getReportRunWithOrgCheck post site-scope authority. */
function runAccess() {
  return {
    metadata: {
      id: RUN_ID,
      reportId: '44444444-4444-4444-8444-444444444444',
      orgId: ORG_ID,
    },
    // #3198 W01: the guard now also returns the run's owner axis and its
    // `reports` row condition (replacing the route's own org_id equality).
    owner: { orgId: ORG_ID },
    ownerCondition: {},
    authority: { scope: { kind: 'unrestricted' } },
    runScopePredicate: {},
  };
}

describe('report run sensitive-read audit', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    selectRows.length = 0;
    getReportRunMock.mockResolvedValue(runAccess());
    loadBrandingMock.mockReset();
    loadBrandingMock.mockResolvedValue(null);
    rowsToCsvMock.mockImplementation((_type: unknown, rows: unknown[]) => `csv:${JSON.stringify(rows)}`);
  });

  it('audits the exact CSV response bytes and actual result-row count', async () => {
    const rows = [{ hostname: 'pc-1' }, { hostname: 'pc-2' }];
    selectRows.push([{
      id: RUN_ID,
      orgId: ORG_ID,
      status: 'completed',
      result: { rows, rowCount: 999 },
      reportType: 'device_inventory',
      reportName: 'Inventory',
      reportFormat: 'csv',
    }]);

    const res = await app().request(`/reports/runs/${RUN_ID}/download`);
    const body = await res.text();

    expect(res.status).toBe(200);
    expect(body).toBe(`csv:${JSON.stringify(rows)}`);
    expect(auditSensitiveReadMock).toHaveBeenCalledWith(expect.anything(), {
      action: 'report.run.download',
      orgId: ORG_ID,
      resourceType: 'report_run',
      resourceId: RUN_ID,
      format: 'csv',
      rowCount: 2,
      byteCount: Buffer.byteLength(body, 'utf8'),
    });
  });

  it.each(['json', 'pdf'] as const)(
    'audits the exact serialized %s response payload',
    async (format) => {
      const result = { rows: [{ hostname: 'pc-1' }], rowCount: 1 };
      selectRows.push([{
      id: RUN_ID,
      orgId: ORG_ID,
      status: 'completed',
        result,
        reportType: 'device_inventory',
        reportName: 'Inventory',
        reportFormat: format,
      }]);

      const res = await app().request(`/reports/runs/${RUN_ID}/download?format=${format}`);
      const body = await res.text();
      const expectedBody = JSON.stringify({ type: 'device_inventory', format, data: result });

      expect(res.status).toBe(200);
      expect(body).toBe(expectedBody);
      expect(auditSensitiveReadMock).toHaveBeenCalledWith(expect.anything(), {
        action: 'report.run.download',
        orgId: ORG_ID,
        resourceType: 'report_run',
        resourceId: RUN_ID,
        format,
        rowCount: 1,
        byteCount: Buffer.byteLength(expectedBody, 'utf8'),
      });
    },
  );

  // #14914: the browser renders the PDF, so the row limit is decided here.
  describe('a software report too large for a PDF', () => {
    const software = (count: number, reportFormat: string, reportType = 'software_inventory') => {
      selectRows.push([{
        id: RUN_ID, orgId: ORG_ID, status: 'completed', reportType, reportName: 'Software', reportFormat,
        result: { rows: Array.from({ length: count }, (_, i) => ({ softwareName: `App ${i}` })) },
      }]);
    };

    it.each([['no format', ''], ['format=pdf', '?format=pdf']])('answers CSV with a note for %s', async (_label, query) => {
      software(4001, 'pdf');
      const res = await app().request(`/reports/runs/${RUN_ID}/download${query}`);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain('text/csv');
      expect(res.headers.get('content-disposition')).toMatch(/software_inventory-report-.*\.csv"$/);
      expect(res.headers.get('x-breeze-report-note')).toBe('pdf_too_large');
      expect(auditSensitiveReadMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ format: 'csv', rowCount: 4001 }));
    });

    it.each([
      ['4,000 rows as PDF', 4000, 'pdf', '', 'software_inventory', 'application/json'],
      ['CSV asked for', 4001, 'pdf', '?format=csv', 'software_inventory', 'text/csv'],
      ['a CSV report', 4001, 'csv', '', 'software_inventory', 'text/csv'],
      ['the JSON snapshot', 4001, 'pdf', '?format=json', 'software_inventory', 'application/json'],
      ['Excel asked for', 4001, 'pdf', '?format=excel', 'software_inventory', 'spreadsheetml'],
      ['another report type', 4001, 'pdf', '', 'device_inventory', 'application/json'],
    ])('leaves %s as it was', async (_label, count, reportFormat, query, type, contentType) => {
      software(count, reportFormat, type);
      const res = await app().request(`/reports/runs/${RUN_ID}/download${query}`);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain(contentType);
      expect(res.headers.get('x-breeze-report-note')).toBeNull();
    });
  });

  it.each(['csv', 'excel'])('a stored run limited to device groups names them in the %s file', async (format) => {
    selectRows.push([{
      id: RUN_ID, orgId: ORG_ID, status: 'completed', reportType: 'device_inventory', reportName: 'Inventory', reportFormat: format,
      result: { rows: [{ hostname: 'pc-1' }], deviceGroups: [{ id: 'g1', name: 'Kiosks' }, { id: 'g2', name: 'Spares' }] },
    }]);
    const res = await app().request(`/reports/runs/${RUN_ID}/download?format=${format}`);
    expect(res.status).toBe(200);
    if (format === 'csv') {
      expect(rowsToCsvMock).toHaveBeenCalledWith('device_inventory', [{ hostname: 'pc-1' }], ['Device groups: Kiosks, Spares']);
    } else {
      const sheet = await (await JSZip.loadAsync(new Uint8Array(await res.arrayBuffer()))).file('xl/worksheets/sheet1.xml')!.async('string');
      expect(sheet).toContain('Device groups: Kiosks, Spares');
    }
  });

  // #9956: "Excel" used to be TSV text saved as .xls (Excel warned on open).
  it('serves Excel as a real .xlsx workbook and audits its byte length', async () => {
    const rows = [{ hostname: 'pc-1', cpuPercent: 12 }];
    selectRows.push([{
      id: RUN_ID,
      orgId: ORG_ID,
      status: 'completed',
      result: { rows },
      reportType: 'device_inventory',
      reportName: 'Inventory',
      reportFormat: 'excel',
    }]);

    const res = await app().request(`/reports/runs/${RUN_ID}/download?format=excel`);
    const body = new Uint8Array(await res.arrayBuffer());

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe(
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    expect(res.headers.get('content-disposition')).toMatch(
      /^attachment; filename="device_inventory-report-\d{4}-\d{2}-\d{2}\.xlsx"$/,
    );
    expect(rowsToXlsxMock).toHaveBeenCalledWith(rows, { headLines: [] });
    const sheet = await (await JSZip.loadAsync(body)).file('xl/worksheets/sheet1.xml')!.async('string');
    expect(sheet).toContain('>hostname</t>');
    expect(sheet).toContain('>cpuPercent</t>');
    expect(sheet).toContain('>pc-1</t>');
    expect(sheet).toContain('<c r="B2"><v>12</v></c>');
    expect(auditSensitiveReadMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      format: 'excel',
      rowCount: 1,
      byteCount: body.byteLength,
    }));
  });

  it('answers 409 without auditing when the rows do not fit an Excel worksheet', async () => {
    const { XlsxLimitError } = await import('@breeze/shared');
    rowsToXlsxMock.mockImplementationOnce(() => {
      throw new XlsxLimitError('too many rows');
    });
    selectRows.push([{
      id: RUN_ID,
      orgId: ORG_ID,
      status: 'completed',
      result: { rows: [{ hostname: 'pc-1' }] },
      reportType: 'device_inventory',
      reportName: 'Inventory',
      reportFormat: 'excel',
    }]);

    const res = await app().request(`/reports/runs/${RUN_ID}/download?format=excel`);

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: expect.stringContaining('CSV') });
    expect(auditSensitiveReadMock).not.toHaveBeenCalled();
  });

  it('does not report an unexpected writer failure as "too large" (no 409, no audit)', async () => {
    rowsToXlsxMock.mockImplementationOnce(() => {
      // An engine RangeError (not the writer's limit error) must not map to 409.
      throw new RangeError('Maximum call stack size exceeded');
    });
    selectRows.push([{
      id: RUN_ID,
      orgId: ORG_ID,
      status: 'completed',
      result: { rows: [{ hostname: 'pc-1' }] },
      reportType: 'device_inventory',
      reportName: 'Inventory',
      reportFormat: 'excel',
    }]);

    const res = await app().request(`/reports/runs/${RUN_ID}/download?format=excel`);

    expect(res.status).toBe(500);
    expect(auditSensitiveReadMock).not.toHaveBeenCalled();
  });

  // #11277: a stored SLA performance run downloaded as Excel was a one-sheet
  // "Report" of priority rows, so every breach was missing from a workbook
  // that read as complete.
  it('serves an SLA performance run as the Priorities / Breaches / Notes workbook', async () => {
    const { emptyTicketSlaPerformanceSummary } = await import('@breeze/shared');
    const base = emptyTicketSlaPerformanceSummary('Business hours follow each ticket calendar.');
    const summary = {
      ...base,
      breaches: {
        cap: 1000,
        stored: 1,
        available: 1400,
        truncated: true,
        rows: [{
          ticketId: 't1', ticketNumber: 'T-1001', subject: 'Printer jam', priority: 'urgent', target: 'response',
          targetMinutes: 60, createdAt: '2026-10-05T09:00:00.000Z', dueAt: '2026-10-05T10:00:00.000Z',
          completedAt: '2026-10-05T11:00:00.000Z', elapsedSlaMinutes: 120, overByMinutes: 60,
        }],
      },
    };
    selectRows.push([{
      id: RUN_ID,
      orgId: ORG_ID,
      status: 'completed',
      result: { rows: summary.rows, summary },
      reportType: 'ticket_sla_performance',
      reportName: 'SLA performance',
      reportFormat: 'excel',
    }]);

    const res = await app().request(`/reports/runs/${RUN_ID}/download?format=excel`);
    const body = new Uint8Array(await res.arrayBuffer());

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe(
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    const zip = await JSZip.loadAsync(body);
    const workbook = await zip.file('xl/workbook.xml')!.async('string');
    expect([...workbook.matchAll(/<sheet name="([^"]+)"/g)].map((m) => m[1])).toEqual(['Priorities', 'Breaches', 'Notes']);
    const priorities = await zip.file('xl/worksheets/sheet1.xml')!.async('string');
    expect(priorities).toContain('>urgent</t>');
    const breaches = await zip.file('xl/worksheets/sheet2.xml')!.async('string');
    expect(breaches).toContain('>T-1001</t>');
    // includeSubjects is false on the stored summary: no subject column at all.
    expect(breaches).not.toContain('>subject</t>');
    expect(breaches).not.toContain('Printer jam');
    const notes = await zip.file('xl/worksheets/sheet3.xml')!.async('string');
    expect(notes).toContain('Breaches: showing 1 of 1400.');
    expect(notes).toContain('Business hours follow each ticket calendar.');
    expect(rowsToXlsxMock).not.toHaveBeenCalled();
    expect(auditSensitiveReadMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      format: 'excel',
      rowCount: summary.rows.length,
      byteCount: body.byteLength,
    }));
  });

  it('refuses an SLA performance Excel download whose stored summary is unreadable (409, no audit)', async () => {
    const { emptyTicketSlaPerformanceSummary } = await import('@breeze/shared');
    const { rows } = emptyTicketSlaPerformanceSummary('x');
    selectRows.push([{
      id: RUN_ID,
      orgId: ORG_ID,
      status: 'completed',
      result: { rows, summary: { notes: [] } },
      reportType: 'ticket_sla_performance',
      reportName: 'SLA performance',
      reportFormat: 'excel',
    }]);

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const res = await app().request(`/reports/runs/${RUN_ID}/download?format=excel`);

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: expect.stringMatching(/breach/i) });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('unreadable summary'), expect.objectContaining({ runId: RUN_ID }));
    warn.mockRestore();
    expect(rowsToXlsxMock).not.toHaveBeenCalled();
    expect(auditSensitiveReadMock).not.toHaveBeenCalled();
  });

  it('does not query or audit a missing or unauthorized run', async () => {
    getReportRunMock.mockResolvedValueOnce(null);

    const res = await app().request(`/reports/runs/${RUN_ID}/download`);

    expect(res.status).toBe(404);
    expect(selectRows).toHaveLength(0);
    expect(auditSensitiveReadMock).not.toHaveBeenCalled();
  });

  it('does not audit a non-completed run', async () => {
    selectRows.push([{
      id: RUN_ID,
      orgId: ORG_ID,
      status: 'failed',
      result: null,
      reportType: 'device_inventory',
      reportName: 'Inventory',
      reportFormat: 'csv',
    }]);

    const res = await app().request(`/reports/runs/${RUN_ID}/download`);

    expect(res.status).toBe(409);
    expect(auditSensitiveReadMock).not.toHaveBeenCalled();
  });

  it('does not audit an empty tabular report', async () => {
    selectRows.push([{
      id: RUN_ID,
      orgId: ORG_ID,
      status: 'completed',
      result: { rows: [] },
      reportType: 'device_inventory',
      reportName: 'Inventory',
      reportFormat: 'csv',
    }]);

    const res = await app().request(`/reports/runs/${RUN_ID}/download`);

    expect(res.status).toBe(409);
    expect(auditSensitiveReadMock).not.toHaveBeenCalled();
  });

  it.each(['json', 'pdf'] as const)('does not audit an empty %s report payload', async (format) => {
    selectRows.push([{
      id: RUN_ID,
      orgId: ORG_ID,
      status: 'completed',
      result: null,
      reportType: 'device_inventory',
      reportName: 'Inventory',
      reportFormat: format,
    }]);

    const res = await app().request(`/reports/runs/${RUN_ID}/download?format=${format}`);

    expect(res.status).toBe(409);
    expect(auditSensitiveReadMock).not.toHaveBeenCalled();
  });

  it.each([
    ['empty object', {}],
    ['empty rows', { rows: [] }],
    ['empty summary', { summary: {} }],
    ['array', []],
    ['scalar', 'malformed'],
  ])('does not audit an empty or malformed JSON report payload: %s', async (_label, result) => {
    selectRows.push([{
      id: RUN_ID,
      orgId: ORG_ID,
      status: 'completed',
      result,
      reportType: 'device_inventory',
      reportName: 'Inventory',
      reportFormat: 'json',
    }]);

    const res = await app().request(`/reports/runs/${RUN_ID}/download?format=json`);

    expect(res.status).toBe(409);
    expect(auditSensitiveReadMock).not.toHaveBeenCalled();
  });

  it('allows a meaningful summary-only JSON report and audits zero result rows', async () => {
    const result = { rows: [], summary: { totalDevices: 0 }, generatedAt: '2026-07-25T00:00:00Z' };
    selectRows.push([{
      id: RUN_ID,
      orgId: ORG_ID,
      status: 'completed',
      result,
      reportType: 'executive_summary',
      reportName: 'Executive Summary',
      reportFormat: 'json',
    }]);

    const res = await app().request(`/reports/runs/${RUN_ID}/download?format=json`);
    const body = await res.text();

    expect(res.status).toBe(200);
    expect(auditSensitiveReadMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: 'report.run.download',
      rowCount: 0,
      byteCount: Buffer.byteLength(body, 'utf8'),
    }));
  });

  it('does not audit a serialization failure', async () => {
    selectRows.push([{
      id: RUN_ID,
      orgId: ORG_ID,
      status: 'completed',
      result: { rows: [{ hostname: 'pc-1' }] },
      reportType: 'device_inventory',
      reportName: 'Inventory',
      reportFormat: 'csv',
    }]);
    rowsToCsvMock.mockImplementationOnce(() => {
      throw new Error('serialization failed');
    });

    const res = await app().request(`/reports/runs/${RUN_ID}/download`);

    expect(res.status).toBe(500);
    expect(auditSensitiveReadMock).not.toHaveBeenCalled();
  });

  it('keeps successful response bytes unchanged when audit delivery is non-blocking', async () => {
    const rows = [{ hostname: 'pc-1' }];
    selectRows.push([{
      id: RUN_ID,
      orgId: ORG_ID,
      status: 'completed',
      result: { rows },
      reportType: 'device_inventory',
      reportName: 'Inventory',
      reportFormat: 'csv',
    }]);
    auditSensitiveReadMock.mockImplementationOnce(() => {
      void Promise.reject(new Error('audit backend unavailable')).catch(() => undefined);
    });

    const res = await app().request(`/reports/runs/${RUN_ID}/download`);

    expect(res.status).toBe(200);
    expect(await res.text()).toBe(`csv:${JSON.stringify(rows)}`);
  });

  // #11282: the staff CSV goes through the same serializer as the portal CSV,
  // keyed by report type, so SLA performance gets its labelled headers.
  it('serializes the staff CSV with the run report type so labelled headers apply', async () => {
    const rows = [{ priority: 'high' }];
    selectRows.push([{
      id: RUN_ID,
      orgId: ORG_ID,
      status: 'completed',
      result: { rows },
      reportType: 'ticket_sla_performance',
      reportName: 'SLA performance',
      reportFormat: 'csv',
    }]);

    const res = await app().request(`/reports/runs/${RUN_ID}/download`);

    expect(res.status).toBe(200);
    expect(rowsToCsvMock).toHaveBeenCalledWith('ticket_sla_performance', rows, []);
  });
});

describe('PDF download branding for org-scoped staff (#12048)', () => {
  const branding = { name: 'Example MSP', logoDataUrl: 'data:image/png;base64,AAAA', logoAspect: 4, pageSize: 'letter' };
  const pdfRow = (format = 'pdf') => ({
    id: RUN_ID, orgId: ORG_ID, status: 'completed',
    result: { rows: [{ hostname: 'pc-1' }], rowCount: 1 },
    reportType: 'device_inventory', reportName: 'Inventory', reportFormat: format,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    selectRows.length = 0;
    getReportRunMock.mockResolvedValue(runAccess());
    loadBrandingMock.mockReset();
  });

  it("attaches the run org's branding, resolved from the access-checked row's org", async () => {
    loadBrandingMock.mockResolvedValue(branding);
    selectRows.push([pdfRow()]);
    const res = await app().request(`/reports/runs/${RUN_ID}/download`);
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.branding).toEqual(branding);
    expect(loadBrandingMock).toHaveBeenCalledExactlyOnceWith(ORG_ID);
  });

  it('never loads branding for a run the caller cannot access', async () => {
    getReportRunMock.mockResolvedValueOnce(null);
    const res = await app().request(`/reports/runs/${RUN_ID}/download`);
    expect(res.status).toBe(404);
    expect(loadBrandingMock).not.toHaveBeenCalled();
  });

  it('does not take the org from the request', async () => {
    loadBrandingMock.mockResolvedValue(branding);
    selectRows.push([pdfRow()]);
    await app().request(`/reports/runs/${RUN_ID}/download?orgId=99999999-9999-4999-8999-999999999999`);
    expect(loadBrandingMock).toHaveBeenCalledExactlyOnceWith(ORG_ID);
  });

  it('omits branding on JSON downloads and for a partner-owned report (no org)', async () => {
    loadBrandingMock.mockResolvedValue(branding);
    selectRows.push([pdfRow('json')]);
    expect((await (await app().request(`/reports/runs/${RUN_ID}/download`)).json()).branding).toBeUndefined();
    selectRows.push([{ ...pdfRow(), orgId: null }]);
    expect((await (await app().request(`/reports/runs/${RUN_ID}/download`)).json()).branding).toBeUndefined();
    expect(loadBrandingMock).not.toHaveBeenCalled();
  });

  it('exports unbranded, and still succeeds, when the loader throws or finds no partner', async () => {
    loadBrandingMock.mockRejectedValueOnce(new Error('db down'));
    selectRows.push([pdfRow()]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const failed = await app().request(`/reports/runs/${RUN_ID}/download`);
    expect(failed.status).toBe(200);
    expect((await failed.json()).branding).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('branding'), expect.objectContaining({ runId: RUN_ID }));
    warn.mockRestore();

    loadBrandingMock.mockResolvedValueOnce({ name: null, logoDataUrl: null, logoAspect: null });
    selectRows.push([pdfRow()]);
    expect((await (await app().request(`/reports/runs/${RUN_ID}/download`)).json()).branding).toBeUndefined();
  });
});
