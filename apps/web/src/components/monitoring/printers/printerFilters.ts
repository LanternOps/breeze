// The order of the printers supplies table, the levels it shows, and the usage
// report under a filter. What a filter means is `matchesPrinterRow`.
import {
  PRINTER_THRESHOLDS,
  type PrinterFleetRow,
  type PrinterState,
  type PrinterSupplyView,
  type PrinterUsageOrg,
  type PrinterUsageRow,
} from '@breeze/shared';
import { sortRows, type TableSort } from '@/lib/tableSort';

export const PRINTER_SORT_KEYS = ['printer', 'org', 'site', 'lowest', 'runsOut', 'pages', 'lastReading'] as const;
export type PrinterSortKey = (typeof PRINTER_SORT_KEYS)[number];

export type PrinterStateFilter = 'all' | 'monitored' | 'attention' | 'runs_out_soon' | 'not_reporting' | 'not_monitored';
/** The site of the page's own scope. State, search and the other filters are the filter bar's. */
export type PrinterFilters = { siteId: string | null };

export const DEFAULT_PRINTER_FILTERS: PrinterFilters = { siteId: null };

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

/** Whether a search finds a printer by what the usage report says of it, such as a serial number it had in the period. */
export function matchesUsageSearch(printer: PrinterUsageRow, orgName: string, query: string): boolean {
  const needle = query.trim().toLowerCase();
  return [printer.name, printer.serialNumber, printer.siteName, orgName].some((value) => (value ?? '').toLowerCase().includes(needle));
}

/** The usage report with only the rows that `keep` takes; the totals of an organization are those of its rows that are left. */
export function filterUsage(
  orgs: readonly PrinterUsageOrg[],
  keep: (printer: PrinterUsageRow, org: PrinterUsageOrg) => boolean,
): PrinterUsageOrg[] {
  return orgs.flatMap((org) => {
    const printers = org.printers.filter((printer) => keep(printer, org));
    return printers.length === 0 ? [] : [{
      ...org,
      printers,
      totalPages: printers.reduce((sum, printer) => sum + printer.pages, 0),
      printerCount: new Set(printers.map((printer) => printer.assetId)).size,
      replacements: printers.reduce((sum, printer) => sum + printer.replaced.length, 0),
    }];
  });
}

/** What needs attention first. */
export const STATE_ORDER: Record<PrinterState, number> = {
  critical: 0,
  low: 1,
  not_reporting: 2,
  no_supply_data: 3,
  ok: 4,
  not_monitored: 5,
};

function smallestBy(
  row: Pick<PrinterFleetRow, 'supplies'>,
  pick: (s: PrinterSupplyView) => number | null,
): PrinterSupplyView | null {
  let best: PrinterSupplyView | null = null;
  let bestValue = Infinity;
  for (const s of row.supplies) {
    const value = pick(s);
    if (value !== null && value < bestValue) {
      best = s;
      bestValue = value;
    }
  }
  return best;
}

/** The supply with the smallest numeric percent, or null when none has one. */
export function lowestSupply(row: Pick<PrinterFleetRow, 'supplies'>): PrinterSupplyView | null {
  return smallestBy(row, (s) => s.percent);
}

/** The supply with the soonest run-out estimate, or null when none has one. */
export function soonestRunOut(row: Pick<PrinterFleetRow, 'supplies'>): PrinterSupplyView | null {
  return smallestBy(row, (s) => s.runsOutInDays);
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
