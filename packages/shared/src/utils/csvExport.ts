/**
 * Shared CSV/TSV cell helpers + row serializers, with spreadsheet-formula-injection
 * neutralization. Kept free of heavy deps (no jsPDF) so both the API (server-side
 * report download) and the web app can import them. `apps/web/src/lib/csvExport.ts`
 * re-exports these for back-compat, and `apps/api/src/services/spreadsheetExport.ts`
 * is a thin compat shim over this module — this file is the single implementation.
 *
 * Every CSV/TSV cell Breeze emits goes through `escapeCsvCell` /
 * `escapeTsvCell` (directly or via `csvRow` / `tsvRow` / `toCsv` / `rowsToCsv` /
 * `rowsToTsv`) — **header cells included**. Headers are not always static
 * literals: `rowsToCsv`/`rowsToTsv` derive them from `Object.keys` of report
 * rows and arbitrary exported datasets, so a custom-field name or SQL alias can
 * end up in the header row.
 */

const FORMULA_PREFIXES = new Set(['=', '+', '-', '@', '\t', '\r', '\n']);

/** A loss such as `-120.50`: a number, not a formula. As text it would be left out of every sum. */
const NEGATIVE_NUMBER = /^-\d+(\.\d+)?$/;

/**
 * Neutralize a value a spreadsheet would interpret as a formula by prefixing a
 * single quote when it starts with a dangerous character. Standard CSV-injection
 * mitigation for dynamic content (e.g. agent-supplied event-log text). A value
 * that is only a negative number stays as it is.
 */
export function neutralizeSpreadsheetFormula(value: string): string {
  if (value.length === 0 || NEGATIVE_NUMBER.test(value)) return value;
  return FORMULA_PREFIXES.has(value[0]!) ? `'${value}` : value;
}

/**
 * Coerce an arbitrary cell value to its display string. `Date` becomes an ISO
 * timestamp; `null`/`undefined` become an empty cell. Objects intentionally
 * stringify the JS way (`[object Object]`) — callers that export jsonb columns
 * JSON-encode them first (see `aiToolsExportWriter`), and doing it here would
 * double-encode those.
 */
export function csvCellToString(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  return String(value ?? '');
}

/** Neutralize then RFC-4180-quote a CSV cell. */
export function escapeCsvCell(value: unknown): string {
  const safe = neutralizeSpreadsheetFormula(csvCellToString(value));
  return `"${safe.replace(/"/g, '""')}"`;
}

/** Neutralize then quote a TSV cell only when it contains tab/quote/newline. */
export function escapeTsvCell(value: unknown): string {
  const safe = neutralizeSpreadsheetFormula(csvCellToString(value));
  return /[\t\r\n"]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/** Render one CSV line, escaping every field. Use this for header rows too. */
export function csvRow(values: readonly unknown[]): string {
  return values.map(escapeCsvCell).join(',');
}

/** Render one TSV line, escaping every field. Use this for header rows too. */
export function tsvRow(values: readonly unknown[]): string {
  return values.map(escapeTsvCell).join('\t');
}

/**
 * Serialize a header row + body rows to a CSV string, neutralizing every cell.
 * Cells are coerced to strings first.
 */
export function toCsv(header: string[], rows: Array<Array<string | number | null | undefined>>): string {
  return [header, ...rows].map(csvRow).join('\n');
}

/** Derive headers from the first row's keys and a string[][] body. */
function extractTable(rows: unknown[]): { headers: string[]; body: string[][] } {
  const headers = Object.keys(rows[0] as Record<string, unknown>);
  const body = rows.map((row) => {
    const record = row as Record<string, unknown>;
    return headers.map((h) => csvCellToString(record[h]));
  });
  return { headers, body };
}

export interface RowsToCsvOptions {
  /**
   * Display label per row key for the header row. A key with no entry keeps the
   * key itself. Only the header row changes: column order and body cells still
   * come from the first row's keys. Labels are escaped like any other cell.
   */
  headerLabels?: Readonly<Record<string, string>>;
  /**
   * Facts about the whole file, one a line after the rows: the header stays the
   * first line. Each line is as wide as the header, for strict readers.
   */
  notes?: readonly string[];
}

function labelled(headers: string[], labels: RowsToCsvOptions['headerLabels']): string[] {
  return labels ? headers.map((h) => (Object.hasOwn(labels, h) ? labels[h]! : h)) : headers;
}

/** Serialize report rows to CSV (header from first row's keys). Empty input → ''. */
export function rowsToCsv(rows: unknown[], options: RowsToCsvOptions = {}): string {
  if (rows.length === 0) return '';
  const { headers, body } = extractTable(rows);
  const notes = (options.notes ?? []).map((note) => headers.map((_, i) => (i === 0 ? note : '')));
  return [csvRow(labelled(headers, options.headerLabels)), ...body.map(csvRow), ...notes.map(csvRow)].join('\n');
}

/** Serialize report rows to TSV (Excel-compatible). Empty input → ''. */
export function rowsToTsv(rows: unknown[], options: Pick<RowsToCsvOptions, 'headerLabels'> = {}): string {
  if (rows.length === 0) return '';
  const { headers, body } = extractTable(rows);
  return [tsvRow(labelled(headers, options.headerLabels)), ...body.map(tsvRow)].join('\n');
}
