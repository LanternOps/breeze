// Printers page hash grammar:
//
//   #supplies&site=<uuid>&sort=-pages&filters=<filter>&q=hp
//   #usage&period=custom&from=2026-11-01&to=2026-11-30
//
// `filters` and `q`, and the old `state`, are the filter bar's (`useListFilterHash`).
// Built on the shared parser/writer in lib/hashParams.ts. The parser ignores
// unknown keys and invalid values and falls back to the defaults; the writer
// drops default values and keeps keys it does not own.
import { parseHashGrammar, writeHashKeys } from '../../../lib/hashParams';
import { formatTableSort, parseTableSort, type TableSort } from '@/lib/tableSort';
import { PRINTER_SORT_KEYS, type PrinterFilters, type PrinterSortKey } from './printerFilters';

export type PrintersTab = 'supplies' | 'usage';
export type UsagePeriod = 'last30' | 'thisMonth' | 'lastMonth' | 'last90' | 'custom';
export type PrintersHashState = {
  tab: PrintersTab;
  filters: PrinterFilters;
  period: UsagePeriod;
  from: string | null;
  to: string | null;
  /** Order of the supplies table; null is the printers' own order, what needs attention first. */
  sort: TableSort<PrinterSortKey> | null;
};

export const PRINTERS_TABS: readonly PrintersTab[] = ['supplies', 'usage'];
export const USAGE_PERIODS: readonly UsagePeriod[] = ['last30', 'thisMonth', 'lastMonth', 'last90', 'custom'];

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function pickOne<T extends string>(values: string[] | undefined, allowed: readonly T[]): T | null {
  const value = values?.[0];
  return value !== undefined && (allowed as readonly string[]).includes(value) ? (value as T) : null;
}

function pickDate(values: string[] | undefined): string | null {
  const value = values?.[0];
  if (value === undefined || !DATE_RE.test(value)) return null;
  // Round trip through a UTC date: 2026-02-31 parses to 2026-03-03 and so fails the comparison.
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value ? value : null;
}

function pickUuid(values: string[] | undefined): string | null {
  const value = values?.[0];
  return value !== undefined && UUID_RE.test(value) ? value : null;
}

/** `hash` may carry the leading `#` or not. */
export function parsePrintersHash(hash: string): PrintersHashState {
  const { tab, params } = parseHashGrammar(hash, PRINTERS_TABS);
  return {
    tab: pickOne([tab ?? ''], PRINTERS_TABS) ?? 'supplies',
    filters: { siteId: pickUuid(params.site) },
    period: pickOne(params.period, USAGE_PERIODS) ?? 'last30',
    from: pickDate(params.from),
    to: pickDate(params.to),
    sort: parseTableSort(params.sort?.[0], PRINTER_SORT_KEYS),
  };
}

/**
 * The site key exactly as the hash spells it, or null when it names none. Not
 * shape-checked: a malformed key must reach the site resolver and show "not
 * found", never fall back to the unfiltered list (`parsePrintersHash` drops it).
 */
export function parsePrintersSite(hash: string): string | null {
  const { params } = parseHashGrammar(hash, PRINTERS_TABS);
  return params.site?.[0] ?? null;
}

/** The hash (no leading `#`) with the site removed and everything else kept. */
export function printersWithoutSite(hash: string): string {
  return writeHashKeys(hash, { site: null }, PRINTERS_TABS).replace(/^#/, '');
}

function withTab(hash: string, tab: PrintersTab): string {
  const parts = hash.replace(/^#/, '').split('&').filter((p) => p !== '');
  const first = parts[0];
  const rest = first !== undefined && !first.includes('=') && (PRINTERS_TABS as readonly string[]).includes(first)
    ? parts.slice(1)
    : parts;
  return `#${[tab, ...rest].join('&')}`;
}

/**
 * Rewrite only the printer-owned keys named in `next` (default values are
 * removed) and keep everything else in `current` untouched.
 */
export function writePrintersHash(current: string, next: Partial<PrintersHashState>): string {
  const owned: Record<string, string[] | null> = {};
  if (next.filters !== undefined) owned.site = next.filters.siteId ? [next.filters.siteId] : null;
  if (next.period !== undefined) owned.period = next.period === 'last30' ? null : [next.period];
  if (next.from !== undefined) owned.from = next.from ? [next.from] : null;
  if (next.to !== undefined) owned.to = next.to ? [next.to] : null;
  if (next.sort !== undefined) owned.sort = next.sort ? [formatTableSort(next.sort)] : null;
  const written = writeHashKeys(current, owned, PRINTERS_TABS);
  return next.tab !== undefined ? withTab(written, next.tab) : written;
}
