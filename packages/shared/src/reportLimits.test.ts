import { describe, expect, it } from 'vitest';
import { reportTooLargeForPdf, SOFTWARE_REPORT_MAX_ROWS, SOFTWARE_REPORT_PDF_MAX_ROWS } from './reportLimits';

describe('report size limits', () => {
  it('limits the PDF of the software report only, from the row after the limit', () => {
    expect([SOFTWARE_REPORT_PDF_MAX_ROWS, SOFTWARE_REPORT_MAX_ROWS]).toEqual([4_000, 300_000]);
    expect(reportTooLargeForPdf('software_inventory', 4_000)).toBe(false);
    expect(reportTooLargeForPdf('software_inventory', 4_001)).toBe(true);
    expect(reportTooLargeForPdf('device_inventory', 1_000_000)).toBe(false);
  });
});
