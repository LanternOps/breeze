import '@/lib/i18n';
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { PrinterUsageRow } from '@breeze/shared';
import { PrinterUsageTable } from './PrinterUsageTable';
import { usageRow } from './printerTestFixtures';

/** Site, serial, start, end, pages, pages per day and replaced, as the wide table reads. */
function cellsOf(over: Partial<PrinterUsageRow>) {
  const row = usageRow(over);
  render(
    <PrinterUsageTable days={30} orgs={[{ orgId: 'org-1', orgName: 'Acme', totalPages: 0, printerCount: 1, replacements: 0, printers: [row] }]} />,
  );
  const line = within(screen.getByTestId('responsive-table-desktop')).getByTestId(/^printer-usage-row-/);
  return [...line.querySelectorAll('td')].slice(1, 8).map((cell) => cell.textContent);
}

describe('PrinterUsageTable — a value that is missing', () => {
  it('tells counters the printer did not report from a site whose name did not come and from nothing replaced', () => {
    expect(cellsOf({ siteName: null, serialNumber: null, startCount: null, endCount: null, pages: 0, pagesPerDay: null })).toEqual([
      'Unknown', '—Not reported', '—Not reported', '—Not reported', '0', '—Not reported', 'None',
    ]);
  });

  it('keeps a zero as a value', () => {
    expect(cellsOf({ startCount: 0, endCount: 0, pages: 0, pagesPerDay: 0 }).slice(2, 6)).toEqual(['0', '0', '0', '0']);
  });
});
