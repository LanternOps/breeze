// What needs attention first, the levels the supplies list shows, and the usage
// report under a filter. What a filter means is `matchesPrinterRow`.
import type {
  PrinterFleetRow,
  PrinterState,
  PrinterSupplyView,
  PrinterUsageOrg,
  PrinterUsageRow,
} from '@breeze/shared';

export type PrinterStateFilter = 'all' | 'monitored' | 'attention' | 'runs_out_soon' | 'not_reporting' | 'not_monitored';
/** The site of the page's own scope. State, search and the other filters are the filter bar's. */
export type PrinterFilters = { siteId: string | null };

export const DEFAULT_PRINTER_FILTERS: PrinterFilters = { siteId: null };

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
