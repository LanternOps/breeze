// Client-side filter, search and fixed sort order for the printers supplies table.
import { PRINTER_THRESHOLDS, type PrinterFleetRow, type PrinterState, type PrinterSupplyView } from '@breeze/shared';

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

function matchesQuery(row: PrinterFleetRow, needle: string): boolean {
  return [row.name, row.orgName, row.siteName, row.model, row.serialNumber, row.ipAddress]
    .some((value) => value !== null && value.toLowerCase().includes(needle));
}

export function filterPrinters(rows: readonly PrinterFleetRow[], filters: PrinterFilters): PrinterFleetRow[] {
  const needle = filters.query.trim().toLowerCase();
  return rows.filter((row) =>
    matchesStateFilter(row, filters.state)
    && (filters.siteId === null || row.siteId === filters.siteId)
    && (needle === '' || matchesQuery(row, needle)));
}

const STATE_ORDER: Record<PrinterState, number> = {
  critical: 0,
  low: 1,
  not_reporting: 2,
  no_supply_data: 3,
  ok: 4,
  not_monitored: 5,
};

function smallestBy(
  row: PrinterFleetRow,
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
export function lowestSupply(row: PrinterFleetRow): PrinterSupplyView | null {
  return smallestBy(row, (s) => s.percent);
}

/** The supply with the soonest run-out estimate, or null when none has one. */
export function soonestRunOut(row: PrinterFleetRow): PrinterSupplyView | null {
  return smallestBy(row, (s) => s.runsOutInDays);
}

export function sortPrinters(rows: readonly PrinterFleetRow[]): PrinterFleetRow[] {
  const lowest = (row: PrinterFleetRow) => lowestSupply(row)?.percent ?? Infinity;
  return [...rows].sort((a, b) =>
    STATE_ORDER[a.state] - STATE_ORDER[b.state]
    || lowest(a) - lowest(b)
    || a.name.localeCompare(b.name));
}
