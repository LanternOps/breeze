import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n, loadLocale } from '@/lib/i18n';

/**
 * #9956 — the browser "Excel" export used to save tab-separated text as
 * `.xls`, which Excel opens only after a format-mismatch warning. It must now
 * download a real .xlsx workbook (a zip, so it starts with the `PK` signature).
 */

const { downloadBlobMock } = vi.hoisted(() => ({ downloadBlobMock: vi.fn() }));

vi.mock('@/lib/downloadBlob', () => ({ downloadBlob: downloadBlobMock }));

import { exportReport } from './reportExport';

// jsdom's Blob has no arrayBuffer()/stream(); FileReader is the portable read.
function blobBytes(blob: Blob): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  });
}

describe('exportReport — Excel format', () => {
  beforeEach(() => {
    downloadBlobMock.mockClear();
  });

  it('downloads a real .xlsx workbook, not TSV text named .xls', async () => {
    await exportReport([{ hostname: 'pc-1', cpuPercent: 5 }], {
      format: 'excel',
      reportType: 'device_inventory',
      timezone: 'UTC',
    });

    expect(downloadBlobMock).toHaveBeenCalledTimes(1);
    const [blob, filename] = downloadBlobMock.mock.calls[0] as [Blob, string];
    expect(filename).toMatch(/^device_inventory-report-\d{4}-\d{2}-\d{2}\.xlsx$/);
    expect(blob.type).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    const bytes = await blobBytes(blob);
    expect(Array.from(bytes.slice(0, 4))).toEqual([0x50, 0x4b, 0x03, 0x04]);
  });

  it('still refuses an empty export', async () => {
    await expect(
      exportReport([], { format: 'excel', reportType: 'device_inventory', timezone: 'UTC' }),
    ).rejects.toThrow('No data to export');
    expect(downloadBlobMock).not.toHaveBeenCalled();
  });
});

describe('an export that is refused, in another language', () => {
  beforeEach(async () => {
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
  });
  afterEach(async () => { await i18n.changeLanguage('en'); });

  it.each(['csv', 'excel'] as const)('says in that language that there is nothing for %s', async (format) => {
    await expect(exportReport([], { format, reportType: 'device_inventory', timezone: 'UTC' })).rejects.toThrow('Keine Daten zum Exportieren');
  });

  it('says in that language that the breaches are missing', async () => {
    await expect(exportReport([{ a: 1 }], { format: 'excel', reportType: 'ticket_sla_performance', timezone: 'UTC' }))
      .rejects.toThrow(/Zusammenfassung.*SLA-Verstöße/);
  });
});
