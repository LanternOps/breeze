/**
 * Context chip payload (spec §11): the user controls data egress per message.
 *   selection → address + values of the current selection
 *   sheet     → used range of the active sheet
 *   none      → { kind: 'none' } (explicit choice, recorded server-side)
 * Over the limits below `cells` is omitted (address/sheetName only) and
 * `tooLarge` tells the person so — the model can still pull narrower data
 * through read tools.
 */
import { parseAddress, type CellValue, type WorkbookContext, type WorkbookContextKind } from '@breeze/office-addin-core';

export const CONTEXT_CELL_CAP = 10_000;
/** What the API takes of `cells` (workbookContextSchema); more is refused with the whole question. */
const MAX_ROWS = 5_000;
const MAX_COLUMNS = 500;

/** The values, or undefined when there are too many. They are not even asked for then: a whole column is a million cells. */
async function readCells(
  context: Excel.RequestContext,
  range: Excel.Range,
): Promise<CellValue[][] | undefined> {
  const { rowCount, columnCount } = range;
  if (rowCount > MAX_ROWS || columnCount > MAX_COLUMNS || rowCount * columnCount > CONTEXT_CELL_CAP)
    return undefined;
  range.load('values');
  await context.sync();
  return range.values as CellValue[][];
}

/**
 * The open workbook's file name (e.g. "Q3 Budget.xlsx"), captured at session
 * create so the per-user history list can tag/filter by file. Returns undefined
 * when Office.js is unavailable or the name can't be read — capture must never
 * block session creation.
 */
export async function captureWorkbookName(): Promise<string | undefined> {
  try {
    return await Excel.run(async (context) => {
      const wb = context.workbook;
      wb.load('name');
      await context.sync();
      const name = wb.name?.trim();
      return name ? name : undefined;
    });
  } catch {
    return undefined;
  }
}

export async function captureWorkbookContext(
  kind: WorkbookContextKind,
): Promise<WorkbookContext | undefined> {
  if (kind === 'none') return { kind: 'none' };
  if (kind === 'selection') {
    return Excel.run(async (context) => {
      const range = context.workbook.getSelectedRange();
      range.load(['address', 'rowCount', 'columnCount']);
      await context.sync();
      const sheetName = parseAddress(range.address).sheet ?? undefined;
      const address = range.address;
      const cells = await readCells(context, range);
      return {
        kind: 'selection',
        address,
        ...(sheetName ? { sheetName } : {}),
        ...(cells ? { cells } : { tooLarge: true }),
      };
    });
  }
  return Excel.run(async (context) => {
    const sheet = context.workbook.worksheets.getActiveWorksheet();
    sheet.load('name');
    const used = sheet.getUsedRangeOrNullObject();
    used.load(['address', 'rowCount', 'columnCount']);
    await context.sync();
    if (used.isNullObject) return { kind: 'sheet', sheetName: sheet.name };
    const { address } = used;
    const sheetName = sheet.name;
    const cells = await readCells(context, used);
    return { kind: 'sheet', sheetName, address, ...(cells ? { cells } : { tooLarge: true }) };
  });
}
