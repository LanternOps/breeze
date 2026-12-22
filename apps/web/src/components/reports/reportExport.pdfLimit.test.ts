import { beforeEach, describe, expect, it, vi } from 'vitest';

const downloadBlob = vi.fn();
vi.mock('@/lib/downloadBlob', () => ({ downloadBlob: (...a: unknown[]) => downloadBlob(...a) }));
const buildReportPdf = vi.fn((..._args: unknown[]) => ({ output: () => new Blob(['%PDF']) }));
vi.mock('@breeze/shared/reportPdf', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@breeze/shared/reportPdf')>()),
  buildReportPdf: (...args: unknown[]) => buildReportPdf(...args),
}));

import { exportReport } from './reportExport';

const save = (reportType: string, count: number) => exportReport(
  Array.from({ length: count }, (_, i) => ({ softwareName: `App ${i}` })),
  { format: 'pdf', reportType, timezone: 'UTC', branding: { name: null, logoDataUrl: null, logoAspect: null } },
);

describe('PDF row limit of the software report (#14914)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('saves CSV above 4,000 rows, says so to the caller, and never builds the PDF', async () => {
    await expect(save('software_inventory', 4001)).resolves.toBe('csv');
    expect(buildReportPdf).not.toHaveBeenCalled();
    expect(downloadBlob).toHaveBeenCalledWith(expect.any(Blob), expect.stringMatching(/^software_inventory-report-.*\.csv$/));
  });

  it.each([['software_inventory', 4000], ['device_inventory', 4001]])('makes the PDF of %s with %i rows', async (type, count) => {
    await expect(save(type, count)).resolves.toBe('pdf');
    expect(buildReportPdf).toHaveBeenCalledOnce();
    expect(downloadBlob).toHaveBeenCalledWith(expect.any(Blob), expect.stringMatching(/\.pdf$/));
  });
});
