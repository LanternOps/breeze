// The printers answer as rows of the shared list, and which of them a filter
// and a search leave. The page has every row, so both are applied here.
import type { FilterCondition, FilterConditionGroup, NetworkAssetListRow, PrinterFleetRow, WebPages } from '@breeze/shared';
import { soonestRunOut } from '../monitoring/printers/printerFilters';
import { isGroup } from '../shared/filter/filterGroup';

/** Ordered by name, so that rows with equal values in the chosen column stay in that order. */
export function toPrinterRows(printers: PrinterFleetRow[]): NetworkAssetListRow[] {
  return printers
    .map(({ assetId, name, orgId, orgName, siteId, siteName, ipAddress, manufacturer, model, ...printer }): NetworkAssetListRow => ({
      id: assetId, name, orgId, orgName, siteId, siteName, ipAddress, manufacturer, model, facts: null, printer,
    }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

/**
 * The web pages of a row: of the asset read, or on Printers of the printers
 * answer, which `toPrinterRows` leaves in `printer`. Undefined with an older API.
 */
export function webPagesOf({ facts, printer }: NetworkAssetListRow): WebPages | undefined {
  return facts?.webPages ?? (printer as Partial<PrinterFleetRow> | undefined)?.webPages;
}

const lower = (value: unknown): string => String(value ?? '').toLowerCase();

function meetsChoice(held: string | undefined, { operator, value }: FilterCondition): boolean {
  const chosen = [value as unknown].flat().some((v) => lower(v) === lower(held));
  switch (operator) {
    case 'equals':
    case 'in':
      return chosen;
    case 'notEquals':
    case 'notIn':
      return !chosen;
    default:
      return false;
  }
}

/** A negative operator keeps the rows without a value. */
function meetsText(held: string | null, { operator, value }: FilterCondition): boolean {
  switch (operator) {
    case 'contains': return lower(held).includes(lower(value));
    case 'notContains': return !lower(held).includes(lower(value));
    case 'isEmpty': return lower(held).trim() === '';
    case 'isNotEmpty': return lower(held).trim() !== '';
    default: return false;
  }
}

function meets(row: NetworkAssetListRow, condition: FilterCondition): boolean {
  switch (condition.field) {
    case 'organization': return meetsChoice(row.orgId, condition);
    case 'site': return meetsChoice(row.siteId, condition);
    case 'printerState': return meetsChoice(row.printer?.state, condition);
    case 'model': return meetsText(row.model, condition);
    case 'runsOutWithinDays': {
      const days = row.printer ? (soonestRunOut(row.printer)?.runsOutInDays ?? null) : null;
      return condition.operator === 'lessThanOrEquals' && days !== null && days <= Number(condition.value);
    }
    // `printerSupports` refuses any other: rather no row than one the filter leaves out.
    default: return false;
  }
}

const meetsGroup = (row: NetworkAssetListRow, { operator, conditions }: FilterConditionGroup): boolean => {
  const one = (entry: FilterConditionGroup['conditions'][number]) => (isGroup(entry) ? meetsGroup(row, entry) : meets(row, entry));
  return operator === 'OR' ? conditions.some(one) : conditions.every(one);
};

/** Whether the list shows the row. Only for a filter that `printerSupports` takes. */
export function matchesPrinterRow(row: NetworkAssetListRow, filter: FilterConditionGroup | null, search: string): boolean {
  const needle = lower(search).trim();
  const texts = [row.name, row.orgName, row.siteName, row.model, row.printer?.serialNumber, row.ipAddress];
  if (needle !== '' && !texts.some((text) => lower(text).includes(needle))) return false;
  return filter === null || meetsGroup(row, filter);
}
