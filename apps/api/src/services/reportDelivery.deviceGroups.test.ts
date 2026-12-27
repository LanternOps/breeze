import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * #13138: a scheduled report scoped to device groups names each group and when
 * its members were last evaluated, in the email body and in the PDF.
 */
const state = vi.hoisted(() => ({
  sent: [] as Array<Record<string, unknown>>,
  pdfCalls: [] as Array<Record<string, unknown>>,
}));
vi.mock('./email', () => ({
  getEmailService: () => ({ sendEmail: vi.fn(async (m: Record<string, unknown>) => { state.sent.push(m); }) }),
}));
vi.mock('./sentry', () => ({ captureException: vi.fn() }));
vi.mock('@breeze/shared/reportPdf', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@breeze/shared/reportPdf')>()),
  buildReportPdf: (_rows: unknown[], opts: Record<string, unknown>) => {
    state.pdfCalls.push(opts);
    return { output: () => new ArrayBuffer(8) };
  },
}));

import { emailReportRun } from './reportDelivery';
import type { ReportDeviceGroupRef } from './reportDeviceGroups';

const groups: ReportDeviceGroupRef[] = [
  { id: 'g1', name: 'Kiosks <A&B>', owner: 'organization', evaluationState: 'current', evaluatedAt: '2026-11-09T17:06:00.000Z', static: false },
  { id: 'g2', name: 'Spares', owner: 'partner', evaluationState: 'current', evaluatedAt: null, static: true },
];

const base = {
  reportName: 'Monthly inventory',
  reportType: 'device_inventory',
  recipients: ['ops@example.com'],
  rows: [{ hostname: 'WS-01' }],
  timezone: 'UTC',
  branding: { name: 'Acme', logoDataUrl: null, logoAspect: null, pageSize: 'a4' as const, dateFormat: 'DD/MM/YYYY' as const, timeFormat: '24h' as const },
  partnerId: null,
};

describe('report email names device groups (#13138)', () => {
  beforeEach(() => { state.sent.length = 0; state.pdfCalls.length = 0; });

  it('email body names the groups', async () => {
    await emailReportRun({ ...base, format: 'csv', deviceGroups: groups });
    const msg = state.sent[0]!;
    expect(msg.text).toContain('Device group: Kiosks <A&B>. Members evaluated 9 Nov 2026, 17:06 UTC');
    expect(msg.text).toContain('Device group: Spares. Static group');
    expect(msg.html).toContain('Device group: Kiosks &lt;A&amp;B&gt;. Members evaluated 9 Nov 2026, 17:06 UTC');
    expect(msg.html).toContain('Device group: Spares. Static group');
  });

  it('the attached CSV names the groups in its last line, as wide as the header', async () => {
    await emailReportRun({ ...base, rows: [{ hostname: 'WS-01', osType: 'windows' }], format: 'csv', deviceGroups: groups });
    const [file] = state.sent[0]!.attachments as Array<{ content: Buffer }>;
    expect(file!.content.toString('utf8').split('\n')).toEqual([
      '"hostname","osType"', '"WS-01","windows"', '"Device groups: Kiosks <A&B>, Spares",""',
    ]);
  });

  it('adds no group line without groups', async () => {
    await emailReportRun({ ...base, format: 'csv' });
    await emailReportRun({ ...base, format: 'csv', deviceGroups: [] });
    for (const msg of state.sent) {
      expect(msg.text).not.toContain('Device group');
      expect(msg.html).not.toContain('Device group');
    }
  });

  it('hands the PDF renderer the groups', async () => {
    await emailReportRun({ ...base, format: 'pdf', deviceGroups: groups });
    expect(state.pdfCalls[0]!.deviceGroups).toEqual(groups);
  });
});
