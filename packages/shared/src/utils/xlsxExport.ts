/**
 * Minimal Office Open XML (.xlsx) writer for report row exports (#9956).
 *
 * The "Excel" report format used to be tab-separated text saved as `.xls`,
 * which Excel opens only after a "file format and extension don't match"
 * warning. This writes a real single-sheet workbook instead. It is used by both
 * the API (`GET /reports/runs/:id/download?format=excel`) and the web client
 * export, so the two paths produce the same file.
 *
 * Scope is deliberately small: one worksheet, inline strings (no shared-string
 * table), no styles part. The zip container comes from `fflate`, which already
 * ships in both runtimes as a dependency of jsPDF.
 *
 * Columns match `rowsToCsv` / `rowsToTsv`: the header row is the first row's
 * keys, verbatim, so scripts that parse the export by column name keep working.
 *
 * Unlike CSV/TSV, cells are NOT formula-neutralized (no leading `'`): every
 * text cell is written as an inline string (`t="inlineStr"`), which Excel never
 * evaluates, and this writer never emits a `<f>` element. Prefixing a quote
 * would only show up as a stray character in the cell.
 */
import { strToU8, zipSync, type Zippable } from 'fflate';
import { csvCellToString } from './csvExport';

export const XLSX_MIME_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

/** Excel worksheet limits; a file past them opens only through "repair". */
export const XLSX_MAX_ROWS = 1_048_576;
export const XLSX_MAX_COLUMNS = 16_384;
export const XLSX_MAX_CELL_CHARS = 32_767;

const SHEET_NAME = 'Report';

/**
 * Thrown when report rows exceed what one Excel worksheet can hold. A distinct
 * class so callers can map exactly this case (e.g. to "use CSV instead")
 * without also swallowing engine RangeErrors such as a stack overflow.
 */
export class XlsxLimitError extends RangeError {
  constructor(message: string) {
    super(message);
    this.name = 'XlsxLimitError';
  }
}

/** Zero-based column index → spreadsheet column letters (0 → A, 26 → AA). */
export function xlsxColumnName(index: number): string {
  let name = '';
  let n = index + 1;
  while (n > 0) {
    const rem = (n - 1) % 26;
    name = String.fromCharCode(65 + rem) + name;
    n = Math.floor((n - 1) / 26);
  }
  return name;
}

// Characters XML 1.0 cannot carry: C0 controls other than tab/LF/CR, lone
// surrogates, and the U+FFFE/U+FFFF non-characters. Leaving any of them in
// makes Excel refuse the file.
const XML_INVALID_CHARS =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

function escapeXml(value: string): string {
  return value
    .replace(XML_INVALID_CHARS, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function truncateCellText(value: string): string {
  if (value.length <= XLSX_MAX_CELL_CHARS) return value;
  // A cut between a high and low surrogate leaves a lone high surrogate, which
  // escapeXml then drops; the rest of the text is kept intact.
  return value.slice(0, XLSX_MAX_CELL_CHARS);
}

/** Smallest integer magnitude with 16 digits; Excel keeps only 15 significant digits. */
const EXCEL_MIN_16_DIGIT_INTEGER = 1e15;

/**
 * A number Excel can store without changing it. Excel keeps 15 significant
 * digits, so an integer of 16 or more digits (a numeric ID or serial, a
 * nanosecond timestamp, anything past 2^53) is written as text to keep the
 * exact digits CSV would have shown. Fractions stay numeric. Strings
 * (leading-zero serials included) and bigints never reach here: they are
 * always written as text.
 */
function isExcelSafeNumber(value: number): boolean {
  if (!Number.isFinite(value)) return false;
  return !Number.isInteger(value) || Math.abs(value) < EXCEL_MIN_16_DIGIT_INTEGER;
}

function cellXml(ref: string, value: unknown): string {
  if (typeof value === 'number' && isExcelSafeNumber(value)) {
    return `<c r="${ref}"><v>${value}</v></c>`;
  }
  if (typeof value === 'boolean') {
    return `<c r="${ref}" t="b"><v>${value ? 1 : 0}</v></c>`;
  }
  const text = escapeXml(truncateCellText(csvCellToString(value)));
  if (text === '') return '';
  return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${text}</t></is></c>`;
}

function rowXml(rowNumber: number, values: readonly unknown[]): string {
  const cells = values.map((value, col) => cellXml(`${xlsxColumnName(col)}${rowNumber}`, value)).join('');
  return cells === '' ? '' : `<row r="${rowNumber}">${cells}</row>`;
}

const XML_DECL = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';

const contentTypes = (sheetCount: number) => XML_DECL
  + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
  + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
  + '<Default Extension="xml" ContentType="application/xml"/>'
  + '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
  + Array.from({ length: sheetCount }, (_, i) =>
    `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')
  + '</Types>';

const ROOT_RELS = XML_DECL
  + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
  + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>'
  + '</Relationships>';

const workbookXml = (names: readonly string[]) => XML_DECL
  + '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
  + 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
  + `<sheets>${names.map((name, i) => `<sheet name="${escapeXml(name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets>`
  + '</workbook>';

const workbookRels = (sheetCount: number) => XML_DECL
  + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
  + Array.from({ length: sheetCount }, (_, i) =>
    `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')
  + '</Relationships>';

function worksheetXml({ rows, headers: fallbackHeaders = [], headLines = [] }: Omit<XlsxSheet, 'name'>): string {
  const headers = rows.length > 0 ? Object.keys(rows[0] as Record<string, unknown>) : [...fallbackHeaders];
  const headerRow = headLines.length + 1;
  if (rows.length + headerRow > XLSX_MAX_ROWS) {
    throw new XlsxLimitError(`Report has ${rows.length} rows; an Excel worksheet holds at most ${XLSX_MAX_ROWS - headerRow} plus a header row`);
  }
  if (headers.length > XLSX_MAX_COLUMNS) {
    throw new XlsxLimitError(`Report has ${headers.length} columns; an Excel worksheet holds at most ${XLSX_MAX_COLUMNS}`);
  }

  const sheetRows = headLines.map((line, i) => rowXml(i + 1, [line]));
  if (headers.length > 0) {
    sheetRows.push(rowXml(headerRow, headers));
    rows.forEach((row, i) => {
      const record = row as Record<string, unknown>;
      sheetRows.push(rowXml(headerRow + 1 + i, headers.map((h) => record[h])));
    });
  }

  return XML_DECL
    + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
    + (headers.length > 0
      ? '<sheetViews><sheetView workbookViewId="0">'
        + `<pane ySplit="${headerRow}" topLeftCell="A${headerRow + 1}" activePane="bottomLeft" state="frozen"/>`
        + '</sheetView></sheetViews>'
      : '')
    + `<sheetData>${sheetRows.join('')}</sheetData>`
    + '</worksheet>';
}

/**
 * `headers` is the header row of a sheet with no rows; otherwise the first row's keys are used.
 * `headLines` are facts about the whole sheet, one a row above the header row.
 */
export type XlsxSheet = {
  name: string;
  rows: readonly unknown[];
  headers?: readonly string[];
  headLines?: readonly string[];
};

/**
 * Serialize named sheets to one .xlsx workbook. Each sheet's header row is its
 * first row's keys. Throws `XlsxLimitError` when any sheet exceeds what an Excel
 * worksheet can hold.
 */
export function sheetsToXlsx(sheets: readonly XlsxSheet[]): Uint8Array<ArrayBuffer> {
  const files: Zippable = {
    '[Content_Types].xml': strToU8(contentTypes(sheets.length)),
    '_rels/.rels': strToU8(ROOT_RELS),
    'xl/workbook.xml': strToU8(workbookXml(sheets.map((sheet) => sheet.name))),
    'xl/_rels/workbook.xml.rels': strToU8(workbookRels(sheets.length)),
  };
  sheets.forEach((sheet, i) => {
    files[`xl/worksheets/sheet${i + 1}.xml`] = strToU8(worksheetXml(sheet));
  });
  // fflate allocates a plain (non-shared) ArrayBuffer; narrowing the type lets
  // callers hand it straight to `new Blob([...])` and Hono's `c.body()`.
  return zipSync(files) as Uint8Array<ArrayBuffer>;
}

/**
 * Serialize report rows to a single-sheet .xlsx workbook. Header row = the
 * first row's keys (same columns as `rowsToCsv`). Empty input yields a valid
 * workbook with an empty sheet. Throws `XlsxLimitError` when the rows or
 * columns exceed what an Excel worksheet can hold.
 */
export function rowsToXlsx(
  rows: readonly unknown[],
  { headLines }: Pick<XlsxSheet, 'headLines'> = {},
): Uint8Array<ArrayBuffer> {
  return sheetsToXlsx([{ name: SHEET_NAME, rows, headLines }]);
}
