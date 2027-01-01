/**
 * Write-preview builder (spec §5): reads what the target cells hold NOW
 * (formulas, not their results) so the Apply/Reject card can show what goes
 * and what comes. ≤200 cells renders a grid, which is also what Undo puts back
 * (tools/undo.ts); above that the same content as text, row by row,
 * and only the formulas are read.
 *
 * A card that shows the cells' content is refused at Apply when that content
 * changed since: nobody approves losing what the card did not show.
 *
 * Every tool that writes to a sheet resolves that sheet HERE, when the change
 * is proposed: the card names it (`target` is sheet-qualified), and the write
 * is pinned to it by its id AND its name (`targetInput.sheetId` +
 * `targetInput.sheetName`), so switching sheets before Apply does not move the
 * write and Revert acts on the same sheet. Excel on Mac can give a deleted
 * sheet's id to a new sheet, so the id alone does not prove it is the same
 * sheet: Apply is refused when no sheet has the captured id, or when the sheet
 * with that id now has a different name or tab position (a rename or move
 * refuses too), and the executor (Apply and Revert) refuses a name mismatch.
 */
import {
  columnLetter,
  parseAddress,
  rangeAddress,
  stripSheet,
  type CellValue,
  type TargetCheck,
  type WritePreview,
} from '@breeze/office-addin-core';
import {
  addressDims,
  assertCellCap,
  MAX_TOOL_CELLS,
  optionalString,
  requireCellMatrix,
  requireString,
  resolveSheet,
  ToolInputError,
} from '../tools/helpers';
import {
  differingCells,
  nameCells,
  readEnteredCells,
  readFormulas,
  withUndoRecord,
  type EnteredCells,
} from '../tools/undo';

export type { WritePreview };

export const PREVIEW_GRID_CELL_CAP = 200;

type SheetTarget = {
  /** Sheet-qualified address of the range the card describes. */
  qualified: string;
  /** Pins the executed write (and its revert) to this sheet. */
  targetInput: { sheetId: string; sheetName: string };
  targetCheck: TargetCheck;
};
/** A target whose content the card shows. */
type ReadTarget = SheetTarget & {
  before: CellValue[][];
  /** What Undo needs; null above the grid cap, where nothing can be undone. */
  undo: EnteredCells | null;
};

/**
 * Refuse when the sheet the card was proposed for no longer exists: no sheet
 * has its id, or the sheet that has it now carries a different name or tab
 * position (a new sheet that reused the id).
 */
function sheetStillExists(sheetId: string, sheetName: string, position: number): TargetCheck {
  return () =>
    Excel.run(async (context) => {
      const sheets = context.workbook.worksheets;
      sheets.load('items/id,items/name,items/position');
      await context.sync();
      const now = sheets.items.find((s) => s.id === sheetId);
      return now && now.name === sheetName && now.position === position
        ? null
        : `The worksheet "${sheetName}" this change was proposed for no longer exists.`;
    });
}

/** Resolve, now, the range the write will target: the sheet named in the
 *  input, else the sheet in the address, else the active sheet. */
async function resolveTarget(
  context: Excel.RequestContext,
  input: Record<string, unknown>,
  address: string,
  dims: { rows: number; cols: number } | null,
): Promise<{ sheet: Excel.Worksheet; range: Excel.Range }> {
  const sheet = await resolveSheet(
    context,
    optionalString(input, 'sheetName'),
    address,
    optionalString(input, 'sheetId'),
  );
  sheet.load(['id', 'name', 'position']);
  const parsed = parseAddress(stripSheet(address));
  const range = sheet.getRange(
    dims ? rangeAddress(parsed.startRow, parsed.startCol, dims.rows, dims.cols) : stripSheet(address),
  );
  range.load('address');
  return { sheet, range };
}

function pinTo(sheet: Excel.Worksheet, range: Excel.Range): SheetTarget {
  return {
    qualified: range.address,
    targetInput: { sheetId: sheet.id, sheetName: sheet.name },
    targetCheck: sheetStillExists(sheet.id, sheet.name, sheet.position),
  };
}

async function captureSheetTarget(input: Record<string, unknown>, address: string): Promise<SheetTarget> {
  return Excel.run(async (context) => {
    const { sheet, range } = await resolveTarget(context, input, address, null);
    await context.sync();
    return pinTo(sheet, range);
  });
}

/** Up to the grid cap all that Undo needs, above it only what the card shows. */
async function readCells(
  context: Excel.RequestContext,
  range: Excel.Range,
  count: number,
): Promise<{ before: CellValue[][]; undo: EnteredCells | null }> {
  if (count > PREVIEW_GRID_CELL_CAP) return { before: await readFormulas(context, range), undo: null };
  const undo = await readEnteredCells(context, range);
  return { before: undo.cells, undo };
}

/** captureSheetTarget plus the content of the cells, checked again at Apply. */
async function readSheetTarget(
  input: Record<string, unknown>,
  address: string,
  dims: { rows: number; cols: number },
): Promise<ReadTarget> {
  return Excel.run(async (context) => {
    const { sheet, range } = await resolveTarget(context, input, address, dims);
    const { before, undo } = await readCells(context, range, dims.rows * dims.cols);
    const target = pinTo(sheet, range);
    return {
      ...target,
      before,
      undo,
      targetCheck: async () => (await target.targetCheck()) ?? cellsUnchanged(target, before),
    };
  });
}

function cellsUnchanged({ qualified, targetInput }: SheetTarget, before: CellValue[][]): Promise<string | null> {
  return Excel.run(async (context) => {
    const sheet = await resolveSheet(context, targetInput.sheetName, undefined, targetInput.sheetId);
    const range = sheet.getRange(stripSheet(qualified));
    const now = await readCells(context, range, before.length * before[0]!.length);
    const changed = differingCells(before, now.before);
    return changed.length === 0
      ? null
      : `The content of ${nameCells(qualified, changed)} changed after this change was proposed.`;
  });
}

function diffCount(before: CellValue[][], after: CellValue[][]): number {
  let changed = 0;
  for (let r = 0; r < after.length; r++) {
    for (let c = 0; c < after[r]!.length; c++) {
      if ((before[r]?.[c] ?? '') !== after[r]![c]) changed++;
    }
  }
  return changed;
}

const isFormula = (cell: CellValue | undefined): boolean => typeof cell === 'string' && cell.startsWith('=');

/** "Row 2: a | b" per row; runs of empty rows on one line. */
function rowsText(cells: CellValue[][], firstRow: number): string {
  const lines: string[] = [];
  for (let r = 0; r < cells.length; r++) {
    const isEmpty = (row: CellValue[]) => row.every((cell) => cell === '' || cell === null);
    if (!isEmpty(cells[r]!)) {
      const row = cells[r]!.map((cell) => String(cell ?? '').replace(/\r?\n/g, ' ↵ ')).join(' | ');
      lines.push(`Row ${firstRow + r}: ${row}`);
      continue;
    }
    const from = r;
    while (r + 1 < cells.length && isEmpty(cells[r + 1]!)) r++;
    lines.push(from === r ? `Row ${firstRow + r}: (empty)` : `Rows ${firstRow + from}–${firstRow + r}: (empty)`);
  }
  return lines.join('\n');
}

/**
 * Card for a write of cell contents. `written` is what the tool was asked to
 * write; Excel leaves a cell alone for null, so the card shows it unchanged.
 */
async function contentPreview(
  toolName: string,
  input: Record<string, unknown>,
  address: string,
  written: CellValue[][],
): Promise<WritePreview> {
  const dims = { rows: written.length, cols: written[0]!.length };
  assertCellCap(dims.rows, dims.cols, `Write to ${address}`);
  const { qualified, targetInput, targetCheck, before, undo } = await readSheetTarget(input, address, dims);
  const after = written.map((row, r) => row.map((cell, c) => cell ?? before[r]?.[c] ?? ''));
  const count = dims.rows * dims.cols;
  if (undo)
    return {
      kind: 'grid',
      toolName,
      target: qualified,
      before,
      after,
      changedCount: diffCount(before, after),
      targetInput: { ...targetInput, ...withUndoRecord(undo) },
      targetCheck,
    };
  const firstRow = parseAddress(qualified).startRow + 1;
  const formulas = differingCells(before, after).filter(([r, c]) => isFormula(before[r]![c])).length;
  const overwritten =
    formulas === 0 ? '' : formulas === 1 ? '; 1 formula is overwritten' : `; ${formulas} formulas are overwritten`;
  const content =
    toolName === 'insert_formula' ? `Every cell gets the formula ${String(written[0]![0])}` : rowsText(after, firstRow);
  return {
    kind: 'text',
    toolName,
    target: qualified,
    before: rowsText(before, firstRow),
    after: `${count} cells${overwritten}.\n${content}`,
    targetInput,
    targetCheck,
  };
}

const ALIGNMENT: Record<string, string> = {
  left: 'aligned left',
  center: 'centered',
  right: 'aligned right',
  top: 'aligned to the top',
  middle: 'centered vertically',
  bottom: 'aligned to the bottom',
};
const COMPARISON: Record<string, string> = {
  greaterThan: 'greater than',
  lessThan: 'less than',
  equalTo: 'equal to',
  between: 'between',
  greaterThanOrEqual: 'greater than or equal to',
  lessThanOrEqual: 'less than or equal to',
};

const asObject = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

/** The formatting format_range will apply, as values: "bold, font color #FF0000". */
function describeFormat(raw: unknown): string {
  const format = asObject(raw);
  const parts: string[] = [];
  if (typeof format.bold === 'boolean') parts.push(format.bold ? 'bold' : 'not bold');
  if (typeof format.italic === 'boolean') parts.push(format.italic ? 'italic' : 'not italic');
  if (typeof format.fontColor === 'string') parts.push(`font color ${format.fontColor}`);
  if (typeof format.fillColor === 'string') parts.push(`background color ${format.fillColor}`);
  if (typeof format.fontSize === 'number') parts.push(`font size ${format.fontSize}`);
  if (typeof format.numberFormat === 'string') parts.push(`number format ${format.numberFormat}`);

  const { edges, style, color } = asObject(format.borders);
  if (Array.isArray(edges) && edges.length > 0) {
    const where = edges.includes('all') ? 'all around and between the cells' : edges.join(', ');
    parts.push(
      style === 'none' ? `no borders (${where})` : `borders (${where})${typeof color === 'string' ? ` in ${color}` : ''}`,
    );
  }

  const { horizontal, vertical, wrapText } = asObject(format.alignment);
  for (const side of [horizontal, vertical])
    if (typeof side === 'string' && ALIGNMENT[side]) parts.push(ALIGNMENT[side]);
  if (typeof wrapText === 'boolean') parts.push(wrapText ? 'wrap text' : 'do not wrap text');

  const rule = asObject(format.conditionalFormat);
  if (rule.type === 'colorScale') parts.push('a color scale by value');
  if (rule.type === 'cellValue') {
    const until = rule.formula2 === undefined ? '' : ` and ${String(rule.formula2)}`;
    const comparison = COMPARISON[String(rule.operator)] ?? String(rule.operator);
    parts.push(`for values ${comparison} ${String(rule.formula1)}${until}: ${describeFormat(rule.format)}`);
  }
  return parts.join(', ');
}

/** "column B (ascending), then column D (descending)". */
function describeSort(raw: unknown, startCol: number): string {
  if (!Array.isArray(raw) || raw.length === 0) throw new ToolInputError('columns must be a non-empty array');
  return raw
    .map((entry) => {
      const { column, ascending } = asObject(entry);
      if (typeof column !== 'number' || !Number.isInteger(column) || column < 0)
        throw new ToolInputError('column must be a non-negative integer offset within the range');
      return `column ${columnLetter(startCol + column)} (${ascending === false ? 'descending' : 'ascending'})`;
    })
    .join(', then ');
}

export async function buildWritePreview(
  toolName: string,
  input: Record<string, unknown>,
): Promise<WritePreview> {
  switch (toolName) {
    case 'write_range': {
      const address = requireString(input, 'address');
      const cells = requireCellMatrix(input, 'cells');
      const { rows, cols } = addressDims(address);
      if (rows * cols !== 1 && (rows !== cells.length || cols !== cells[0]!.length))
        throw new ToolInputError(
          `cells is ${cells.length}x${cells[0]!.length} but ${stripSheet(address)} is ${rows}x${cols}`,
        );
      return contentPreview(toolName, input, address, cells);
    }
    case 'insert_formula': {
      const address = requireString(input, 'address');
      const formula = requireString(input, 'formula');
      if (!isFormula(formula)) throw new ToolInputError('formula must start with "="');
      const { rows, cols } = addressDims(address);
      assertCellCap(rows, cols, `Formula fill of ${address}`);
      const written = Array.from({ length: rows }, () => Array.from({ length: cols }, () => formula));
      return contentPreview(toolName, input, address, written);
    }
    case 'create_sheet': {
      const name = requireString(input, 'name');
      return { kind: 'summary', toolName, target: name, description: `Create a new sheet named "${name}"` };
    }
    case 'format_range': {
      const address = requireString(input, 'address');
      const values = describeFormat(input.format);
      if (!values) throw new ToolInputError('format contained nothing that can be applied');
      const { qualified, targetInput, targetCheck } = await captureSheetTarget(input, address);
      return {
        kind: 'summary',
        toolName,
        target: qualified,
        description: `Format ${qualified}: ${values}`,
        targetInput,
        targetCheck,
      };
    }
    case 'create_table': {
      const address = requireString(input, 'address');
      const { qualified, targetInput, targetCheck } = await captureSheetTarget(input, address);
      return {
        kind: 'summary',
        toolName,
        target: qualified,
        description: `Create a table over ${qualified}`,
        targetInput,
        targetCheck,
      };
    }
    case 'create_pivot_table': {
      const sourceAddress = requireString(input, 'sourceAddress');
      const destinationAddress = requireString(input, 'destinationAddress');
      const rows = Array.isArray(input.rows) ? (input.rows as unknown[]).map(String) : [];
      const columns = Array.isArray(input.columns) ? (input.columns as unknown[]).map(String) : [];
      const values = Array.isArray(input.values)
        ? (input.values as Array<{ field?: unknown; aggregation?: unknown }>).map((v) => {
            const field = typeof v?.field === 'string' ? v.field : '?';
            const agg = typeof v?.aggregation === 'string' ? v.aggregation : 'sum';
            return `${agg} of ${field}`;
          })
        : [];
      const parts = [
        `Rows: ${rows.join(', ') || '—'}`,
        ...(columns.length ? [`Columns: ${columns.join(', ')}`] : []),
        `Values: ${values.join(', ') || '—'}`,
      ];
      // The executor puts the pivot on the SOURCE range's sheet.
      const source = await captureSheetTarget(input, sourceAddress);
      const destination = `${source.qualified.slice(0, source.qualified.lastIndexOf('!') + 1)}${stripSheet(destinationAddress)}`;
      return {
        kind: 'summary',
        toolName,
        target: destination,
        description: `PivotTable from ${source.qualified}. ${parts.join('. ')}.`,
        targetInput: source.targetInput,
        targetCheck: source.targetCheck,
      };
    }
    case 'create_chart': {
      const sourceAddress = requireString(input, 'sourceAddress');
      const chartType = requireString(input, 'chartType');
      const title = optionalString(input, 'title');
      const { qualified, targetInput, targetCheck } = await captureSheetTarget(input, sourceAddress);
      return {
        kind: 'summary',
        toolName,
        target: qualified,
        description: `Create a ${chartType === 'columnClustered' ? 'column' : chartType} chart from ${qualified}${title ? ` titled "${title}"` : ''}`,
        targetInput,
        targetCheck,
      };
    }
    case 'clear_range': {
      const address = requireString(input, 'address');
      const what = input.what ?? 'contents';
      if (what !== 'contents' && what !== 'formats' && what !== 'all')
        throw new ToolInputError('what must be one of "contents", "formats", or "all"');
      if (what === 'formats') {
        const { qualified, targetInput, targetCheck } = await captureSheetTarget(input, address);
        return {
          kind: 'summary',
          toolName,
          target: qualified,
          description: `Clear the formatting of ${qualified}; the contents stay.`,
          targetInput,
          targetCheck,
        };
      }
      const after =
        what === 'all' ? 'Empty cells without formatting.' : 'Empty cells; the formatting stays.';
      const dims = addressDims(address);
      const count = dims.rows * dims.cols;
      if (count > MAX_TOOL_CELLS) {
        const { qualified, targetInput, targetCheck } = await captureSheetTarget(input, address);
        const before = `${count} cells – too many to show here. Look at the sheet before you apply this.`;
        return { kind: 'text', toolName, target: qualified, before, after, targetInput, targetCheck };
      }
      const { qualified, targetInput, targetCheck, before } = await readSheetTarget(input, address, dims);
      const formulas = before.flat().filter(isFormula).length;
      const removed = formulas === 0 ? '' : formulas === 1 ? ' 1 formula is removed.' : ` ${formulas} formulas are removed.`;
      return {
        kind: 'text',
        toolName,
        target: qualified,
        before: rowsText(before, parseAddress(qualified).startRow + 1),
        after: after + removed,
        targetInput,
        targetCheck,
      };
    }
    case 'sort_range': {
      const address = requireString(input, 'address');
      const { startRow, startCol } = parseAddress(stripSheet(address));
      const by = describeSort(input.columns, startCol);
      const header = input.hasHeaders === true ? ` Row ${startRow + 1} is the header and stays in place.` : '';
      const { qualified, targetInput, targetCheck } = await captureSheetTarget(input, address);
      return {
        kind: 'summary',
        toolName,
        target: qualified,
        description: `Sort the rows of ${qualified} by ${by}.${header}`,
        targetInput,
        targetCheck,
      };
    }
    default:
      return { kind: 'summary', toolName, target: '', description: `Run ${toolName}` };
  }
}
