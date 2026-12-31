// Client-side filter, search and sort order for the printers supplies table.
import {
  PRINTER_THRESHOLDS,
  type PrinterFleetRow,
  type PrinterState,
  type PrinterSupplyView,
  type PrinterUsageOrg,
} from '@breeze/shared';
import { sortRows, type TableSort } from '@/lib/tableSort';

export const PRINTER_SORT_KEYS = ['printer', 'org', 'site', 'lowest', 'runsOut', 'pages', 'lastReading'] as const;
export type PrinterSortKey = (typeof PRINTER_SORT_KEYS)[number];

export type PrinterStateFilter = 'all' | 'monitored' | 'attention' | 'runs_out_soon' | 'not_reporting' | 'not_monitored';
export type PrinterFilters = { state: PrinterStateFilter; siteId: string | null; query: string };

export const PRINTER_STATE_FILTERS: readonly PrinterStateFilter[] = [
  'all', 'monitored', 'attention', 'runs_out_soon', 'not_reporting', 'not_monitored',
];

export const DEFAULT_PRINTER_FILTERS: PrinterFilters = { state: 'all', siteId: null, query: '' };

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

const contains = (values: ReadonlyArray<string | null | undefined>, needle: string): boolean =>
  values.some((value) => value?.toLowerCase().includes(needle));

const searched = (row: PrinterFleetRow) => [row.name, row.orgName, row.siteName, row.model, row.serialNumber, row.ipAddress];

export function filterPrinters(rows: readonly PrinterFleetRow[], filters: PrinterFilters): PrinterFleetRow[] {
  const needle = filters.query.trim().toLowerCase();
  return rows.filter((row) =>
    matchesStateFilter(row, filters.state)
    && (filters.siteId === null || row.siteId === filters.siteId)
    && (needle === '' || contains(searched(row), needle)));
}

/**
 * The usage report under the same state and search as the supplies list. The
 * report carries no state, so it is taken from the printer's row in `rows`; the
 * totals of an organization are those of the rows that are left. The site is
 * the request's own scope.
 */
export function filterUsage(orgs: readonly PrinterUsageOrg[], rows: readonly PrinterFleetRow[], filters: PrinterFilters): PrinterUsageOrg[] {
  const needle = filters.query.trim().toLowerCase();
  if (filters.state === 'all' && needle === '') return [...orgs];
  const byAsset = new Map(rows.map((row) => [row.assetId, row]));
  return orgs.flatMap((org) => {
    const printers = org.printers.filter((printer) => {
      const row = byAsset.get(printer.assetId);
      if (filters.state !== 'all' && !(row && matchesStateFilter(row, filters.state))) return false;
      return needle === '' || contains([printer.name, printer.serialNumber, printer.siteName, org.orgName, ...(row ? searched(row) : [])], needle);
    });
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
