import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const downloadBlob = vi.fn();
vi.mock('@/lib/downloadBlob', () => ({ downloadBlob: (...a: unknown[]) => downloadBlob(...a) }));
const buildReportPdf = vi.fn((..._args: unknown[]) => ({ output: () => new Blob(['%PDF']) }));
vi.mock('@breeze/shared/reportPdf', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@breeze/shared/reportPdf')>()),
  buildReportPdf: (...args: unknown[]) => buildReportPdf(...args),
}));

import { exportReport } from './reportExport';

// 03:30 UTC on Nov 5 is still Nov 4 in New York.
const NOVEMBER = '2026-11-05T03:30:00Z';
const save = (format: 'csv' | 'pdf' | 'excel', generatedAt?: string | null, orgName?: string) => exportReport([{ hostname: 'WS-01' }], {
  format, reportType: 'device_inventory', timezone: 'America/New_York', generatedAt, orgName,
  branding: { name: null, logoDataUrl: null, logoAspect: null },
});
const printed = () => (buildReportPdf.mock.calls[0]![1] as { generatedAt: Date }).generatedAt.toISOString();

describe('the day of a report', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2027-01-02T12:00:00Z') });
  });
  afterEach(() => { vi.useRealTimers(); });

  it('is the day of the run, in the text and in the name, in the zone of the page', async () => {
    await save('pdf', NOVEMBER);
    expect(printed()).toBe('2026-11-05T03:30:00.000Z');
    expect(downloadBlob).toHaveBeenCalledWith(expect.any(Blob), 'device_inventory-report-2026-11-04.pdf');
  });

  it.each([['csv', 'csv'], ['excel', 'xlsx']] as const)('names the %s file after it, too', async (format, extension) => {
    await save(format, NOVEMBER);
    expect(downloadBlob).toHaveBeenCalledWith(expect.any(Blob), `device_inventory-report-2026-11-04.${extension}`);
  });

  it('starts with the organization the report is of', async () => {
    await save('pdf', NOVEMBER, 'Acme Corp');
    expect(downloadBlob).toHaveBeenCalledWith(expect.any(Blob), 'acme-corp-device_inventory-report-2026-11-04.pdf');
  });

  it.each([undefined, null, 'not a date'])('is today for a report made now (%s)', async (generatedAt) => {
    await save('pdf', generatedAt);
    expect(printed()).toBe('2027-01-02T12:00:00.000Z');
    expect(downloadBlob).toHaveBeenCalledWith(expect.any(Blob), 'device_inventory-report-2027-01-02.pdf');
  });
});
