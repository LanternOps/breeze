/**
 * What Undo needs beyond the "before" grid on the card.
 *
 * The approval store undoes a change by running write_range with the "before"
 * grid and the preview's `targetInput`. That `targetInput` carries one
 * UndoRecord per change, under a symbol so that nothing the assistant sends
 * can stand in for it. The record learns from the applied write what Excel
 * stored in the cells; from then on a write_range that carries it IS the Undo.
 *
 * Undo compares the cells with what was stored. When somebody changed them
 * meanwhile, the first press writes nothing and asks (the reason is shown on
 * the entry, next to the Undo button); pressing Undo again confirms.
 */
import { columnLetter, parseAddress, type CellValue } from '@breeze/office-addin-core';
import { ToolInputError } from './helpers';

/** A second press sooner than this is a double click, not an answer. */
const CONFIRM_AFTER_MS = 800;
const NAMED_CELLS = 3;

/** What a grid of cells holds: formula texts and typed constants, and number formats. */
export type StoredCells = { formulas: CellValue[][]; numberFormats: string[][] };

export type UndoRecord = {
  /** Number formats before the write: entering a date or a percentage changes them. */
  formatsBefore: string[][];
  /** What the cells held right after the write; unset until it was applied. */
  written?: StoredCells;
  /** The cells as they were when Undo asked, and when it asked. */
  asked?: { formulas: CellValue[][]; at: number };
  running?: boolean;
};

const UNDO = Symbol('undo');

export function withUndoRecord(formatsBefore: string[][]): Record<string, unknown> {
  const record: UndoRecord = { formatsBefore };
  return { [UNDO]: record };
}

export function undoRecordOf(input: Record<string, unknown>): UndoRecord | undefined {
  return (input as { [UNDO]?: UndoRecord })[UNDO];
}

/** Month names as Excel reads them in en-US, which is how the API enters a text. */
const LIKE_A_DATE = /^(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\W*\d/i;

/**
 * The cell as it has to be entered to become the same again. `formulas` reads
 * a formula text or a typed constant, and both can be written back as they
 * are. Only a TEXT that Excel would take for something else ("007", "3/4",
 * "=x", "TRUE") needs the leading apostrophe that Excel itself uses for it.
 */
function enteredAs(formula: CellValue, value: CellValue, valueType: string, numberFormat: string): CellValue {
  const isText = valueType === 'String' && typeof formula === 'string' && formula === value;
  if (!isText || formula === '') return formula;
  if (numberFormat === '@' && !formula.startsWith('=')) return formula;
  const staysText = /^\p{L}/u.test(formula) && !/^(true|false)$/i.test(formula) && !LIKE_A_DATE.test(formula);
  return staysText ? formula : `'${formula}`;
}

export function enteredCells(range: Excel.Range): CellValue[][] {
  const { formulas, values, valueTypes, numberFormat } = range;
  return formulas.map((row, r) =>
    row.map((formula, c) =>
      enteredAs(formula as CellValue, values[r]![c] as CellValue, String(valueTypes[r]![c]), String(numberFormat[r]![c])),
    ),
  );
}

/** Positions whose content differs between two grids of the same size. */
export function differingCells(a: CellValue[][], b: CellValue[][]): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  a.forEach((row, r) => row.forEach((cell, c) => cell !== b[r]?.[c] && out.push([r, c])));
  return out;
}

/** "cell B2", "cells B2 and C3", "12 cells (B2, B3, B4, …)". */
export function nameCells(address: string, cells: Array<[number, number]>): string {
  const { startRow, startCol } = parseAddress(address);
  const names = cells.slice(0, NAMED_CELLS).map(([r, c]) => `${columnLetter(startCol + c)}${startRow + r + 1}`);
  if (cells.length === 1) return `cell ${names[0]}`;
  if (cells.length <= NAMED_CELLS) return `cells ${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
  return `${cells.length} cells (${names.join(', ')}, …)`;
}

/** Queue the read that lets a later Undo see whether somebody changed the cells. */
export function loadStored(range: Excel.Range): void {
  range.load(['formulas', 'numberFormat']);
}

export function storedCells(range: Excel.Range): StoredCells {
  return {
    formulas: range.formulas as CellValue[][],
    numberFormats: range.numberFormat as string[][],
  };
}

/** Put `before` back into `range`, or throw the question when the cells were changed. */
export async function undoWrite(
  context: Excel.RequestContext,
  range: Excel.Range,
  before: CellValue[][],
  record: UndoRecord,
): Promise<void> {
  const written = record.written!;
  range.load('address');
  loadStored(range);
  await context.sync();
  const now = storedCells(range);
  const address = range.address;

  const changed = differingCells(now.formulas, written.formulas);
  if (changed.length > 0) {
    const answered =
      record.asked !== undefined &&
      Date.now() - record.asked.at >= CONFIRM_AFTER_MS &&
      differingCells(now.formulas, record.asked.formulas).length === 0;
    if (!answered) {
      record.asked = { formulas: now.formulas, at: Date.now() };
      const what = nameCells(address, changed);
      throw new ToolInputError(
        `Nothing was undone yet: ${what} changed after this edit. ` +
          'Press Undo again to put back what was there before the edit; the later changes will be lost.',
      );
    }
  }

  // A format that the write itself gave the cell goes; one chosen since stays.
  const formats = now.numberFormats.map((row, r) =>
    row.map((format, c) =>
      format === written.numberFormats[r]?.[c] ? (record.formatsBefore[r]?.[c] ?? format) : format,
    ),
  );
  // A formula entered into a cell formatted as text would stay a text.
  const whileEntering = formats.map((row, r) =>
    row.map((format, c) => {
      const cell = before[r]?.[c];
      return format === '@' && typeof cell === 'string' && cell.startsWith('=') ? 'General' : format;
    }),
  );
  const same = (a: string[][], b: string[][]) => differingCells(a, b).length === 0;
  if (!same(whileEntering, now.numberFormats)) {
    range.numberFormat = whileEntering;
    await context.sync();
  }
  range.formulas = before;
  loadStored(range);
  await context.sync();
  if (!same(range.numberFormat as string[][], formats)) {
    range.numberFormat = formats;
    await context.sync();
  }
}
