// CSV builders for the printers page. Headers come from translated labels;
// state, partial and note cells are machine values so a spreadsheet can filter
// on them in any language. Cells are formula-neutralised and quoted by toCsv.
import type { NetworkAssetListRow, PrinterUsageOrg } from '@breeze/shared';
import { toCsv } from '../../../lib/csvExport';
import { lowestSupply, soonestRunOut } from './printerFilters';

export type SuppliesCsvLabels = {
  organization: string;
  site: string;
  printer: string;
  model: string;
  serial: string;
  state: string;
  lowestSupply: string;
  lowestPercent: string;
  runsOutDays: string;
  pages30d: string;
  /** Column flagging a 30-day count that the readings do not fully cover (a floor, not a total). */
  pages30dPartial: string;
  lifeCount: string;
  lastReading: string;
};

export type UsageCsvLabels = {
  organization: string;
  site: string;
  printer: string;
  serial: string;
  startCount: string;
  endCount: string;
  pages: string;
  pagesPerDay: string;
  daysCovered: string;
  partial: string;
  replaced: string;
  notes: string;
};

/** One line for each row of the supplies list, in its order. */
export function suppliesCsv(rows: readonly NetworkAssetListRow[], labels: SuppliesCsvLabels): string {
  const header = [
    labels.organization, labels.site, labels.printer, labels.model, labels.serial, labels.state,
    labels.lowestSupply, labels.lowestPercent, labels.runsOutDays, labels.pages30d, labels.pages30dPartial, labels.lifeCount, labels.lastReading,
  ];
  const body = rows.flatMap(({ printer, ...row }) => {
    if (!printer) return [];
    const lowest = lowestSupply(printer);
    const runOut = soonestRunOut(printer);
    return [[
      row.orgName,
      row.siteName,
      row.name,
      row.model,
      printer.serialNumber,
      printer.state,
      lowest?.label,
      lowest?.percent,
      runOut?.runsOutInDays,
      printer.pages30d,
      String(printer.pages30dPartial),
      printer.lifeCount,
      printer.lastPolledAt,
    ]];
  });
  return toCsv(header, body);
}

export function usageCsv(orgs: readonly PrinterUsageOrg[], labels: UsageCsvLabels): string {
  const header = [
    labels.organization, labels.site, labels.printer, labels.serial, labels.startCount, labels.endCount,
    labels.pages, labels.pagesPerDay, labels.daysCovered, labels.partial, labels.replaced, labels.notes,
  ];
  const body = orgs.flatMap((org) => org.printers.map((p) => [
    org.orgName,
    p.siteName,
    p.name,
    p.serialNumber,
    p.startCount,
    p.endCount,
    p.pages,
    p.pagesPerDay,
    p.daysCovered,
    String(p.partial),
    p.replaced.map((r) => `${r.label}:${r.on}`).join('; '),
    p.breaks.map((b) => `${b.kind}:${b.on}`).join('; '),
  ]));
  return toCsv(header, body);
}
