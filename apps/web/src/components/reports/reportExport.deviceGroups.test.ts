import { beforeEach, describe, expect, it, vi } from 'vitest';

const downloadBlob = vi.fn();
vi.mock('@/lib/downloadBlob', () => ({ downloadBlob: (...args: unknown[]) => downloadBlob(...args) }));
const buildReportPdf = vi.fn((..._args: unknown[]) => ({ output: () => new Blob(['%PDF']) }));
vi.mock('@breeze/shared/reportPdf', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@breeze/shared/reportPdf')>()),
  buildReportPdf: (...args: unknown[]) => buildReportPdf(...args),
}));

// The workbook itself is covered beside the writer, in @breeze/shared.
const rowsToXlsx = vi.hoisted(() => vi.fn((..._args: unknown[]) => new Uint8Array([1])));
vi.mock('@breeze/shared', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@breeze/shared')>()),
  rowsToXlsx,
}));

import '@/lib/i18n';
import { exportReport, type ReportDeviceGroups } from './reportExport';

const GROUPS: ReportDeviceGroups = [
  { name: 'Servers', evaluationState: 'current', evaluatedAt: '2026-12-01T00:00:00Z', static: false },
  { name: 'Front "desk", 2nd floor', evaluationState: 'current', evaluatedAt: null, static: true },
];
const ROWS = [{ hostname: 'pc-1', os: 'windows', ram: 16 }, { hostname: 'pc-2', os: 'macos', ram: 8 }];

const save = (format: 'csv' | 'excel' | 'pdf', deviceGroups?: ReportDeviceGroups) => exportReport(ROWS, {
  format, reportType: 'device_inventory', timezone: 'UTC', deviceGroups,
  branding: { name: null, logoDataUrl: null, logoAspect: null },
});

// jsdom's Blob has no text(); FileReader is the portable read.
function savedText(): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error);
    reader.readAsText(downloadBlob.mock.calls[0]![0] as Blob);
  });
}

describe('the file of a report limited to device groups names them', () => {
  beforeEach(() => vi.clearAllMocks());

  it('CSV: in a last line as wide as the header, which stays the first line', async () => {
    await save('csv', GROUPS);
    expect((await savedText()).split('\n')).toEqual([
      '"hostname","os","ram"',
      '"pc-1","windows","16"',
      '"pc-2","macos","8"',
      '"Device groups: Servers, Front ""desk"", 2nd floor","",""',
    ]);
  });

  it('Excel: in a line above the header', async () => {
    await save('excel', GROUPS);
    expect(rowsToXlsx).toHaveBeenCalledWith(ROWS, { headLines: ['Device groups: Servers, Front "desk", 2nd floor'] });
  });

  it('PDF: hands the groups to the renderer, which prints them under the title', async () => {
    await save('pdf', GROUPS);
    expect(buildReportPdf).toHaveBeenCalledWith(ROWS, expect.objectContaining({ deviceGroups: GROUPS }));
  });

  it.each([['none given', undefined], ['an empty list', []]])('says nothing of groups with %s', async (_name, groups) => {
    await save('csv', groups);
    expect((await savedText()).split('\n')).toHaveLength(3);
    await save('excel', groups);
    expect(rowsToXlsx).toHaveBeenCalledWith(ROWS, { headLines: [] });
  });
});
