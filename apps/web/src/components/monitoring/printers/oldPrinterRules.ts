// How the printers table ordered and filtered before it became the shared list.
// Imported only by *.test.ts(x) files, which hold the shared list to it.
import { PRINTER_THRESHOLDS, type PrinterFleetRow } from '@breeze/shared';
import { sortRows, type TableSort } from '@/lib/tableSort';
import { STATE_ORDER, lowestSupply, soonestRunOut, type PrinterStateFilter } from './printerFilters';

export const PRINTER_SORT_KEYS = ['printer', 'org', 'site', 'lowest', 'runsOut', 'pages', 'lastReading'] as const;
export type PrinterSortKey = (typeof PRINTER_SORT_KEYS)[number];

/** What the summary counts, by the words of the old addresses. */
export function matchesStateFilter(row: PrinterFleetRow, filter: PrinterStateFilter): boolean {
  switch (filter) {
    case 'all':
      return true;
    case 'monitored':
      return row.state !== 'not_monitored';
    case 'attention':
      return row.state === 'low' || row.state === 'critical';
    case 'runs_out_soon':
      return row.supplies.some((s) => s.runsOutInDays !== null && s.runsOutInDays <= PRINTER_THRESHOLDS.soonDays);
    case 'not_reporting':
      return row.state === 'not_reporting';
    case 'not_monitored':
      return row.state === 'not_monitored';
    default:
      return true;
  }
}

/** The chosen column, and where that says nothing: what needs attention first. */
export function sortPrinters(rows: readonly PrinterFleetRow[], sort: TableSort<PrinterSortKey> | null = null): PrinterFleetRow[] {
  const lowest = (row: PrinterFleetRow) => lowestSupply(row)?.percent ?? Infinity;
  const byAttention = [...rows].sort((a, b) =>
    STATE_ORDER[a.state] - STATE_ORDER[b.state]
    || lowest(a) - lowest(b)
    || a.name.localeCompare(b.name));
  return sortRows(byAttention, sort, {
    printer: (row) => row.name,
    org: (row) => row.orgName,
    site: (row) => row.siteName,
    lowest: (row) => lowestSupply(row)?.percent,
    runsOut: (row) => soonestRunOut(row)?.runsOutInDays,
    pages: (row) => row.pages30d,
    lastReading: (row) => (row.lastPolledAt ? Date.parse(row.lastPolledAt) : null),
  });
}
