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

/** What the cells held before the write, beyond the grid that the card shows. */
type BeforeWrite = {
  /** Number formats: entering a date or a percentage changes them. */
  numberFormats: string[][];
  /**
   * The text itself where the cell held a typed text, else null. How a text has
   * to be entered depends on the format the cell has at Undo, not on the one it
   * had when the card was made.
   */
  texts: (string | null)[][];
};

export type UndoRecord = {
  before: BeforeWrite;
  /** What the cells held right after the write; unset until it was applied. */
  written?: StoredCells;
  /** The cells as they were when Undo asked, and when it asked. */
  asked?: { formulas: CellValue[][]; at: number };
  running?: boolean;
};

const UNDO = Symbol('undo');

export function withUndoRecord(before: BeforeWrite): Record<string, unknown> {
  const record: UndoRecord = { before };
  return { [UNDO]: record };
}

export function undoRecordOf(input: Record<string, unknown>): UndoRecord | undefined {
  return (input as { [UNDO]?: UndoRecord })[UNDO];
}

/** Month names as Excel reads them in en-US, which is how the API enters a text. */
const LIKE_A_DATE = /^(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\W*\d/i;

/**
 * A text as the card shows it: with the leading apostrophe that Excel itself
 * uses where it would take the text for something else ("007", "3/4", "=x",
 * "TRUE"). Formulas and other constants are shown as `formulas` reads them.
 * Undo does not rely on this guess: see undoWrite.
 */
function textAsShown(text: string, numberFormat: string): string {
  if (numberFormat === '@' && !text.startsWith('=')) return text;
  const staysText = /^\p{L}/u.test(text) && !/^(true|false)$/i.test(text) && !LIKE_A_DATE.test(text);
  return staysText ? text : `'${text}`;
}

/**
 * Cells that a formula in ANOTHER cell fills (=UNIQUE, =FILTER, …). Nothing is
 * entered in them, and a value put there would block that formula (#SPILL!).
 * Costs one call per cell.
 */
async function spilledCells(context: Excel.RequestContext, range: Excel.Range): Promise<boolean[][] | null> {
  const rows = range.formulas.length;
  const cols = range.formulas[0]!.length;
  if (!Office.context.requirements.isSetSupported('ExcelApi', '1.12')) return null;
  range.load('hasSpill');
  await context.sync();
  if (range.hasSpill === false) return null;
  const { startRow, startCol } = parseAddress(range.address);
  const parents = Array.from({ length: rows }, (_, r) =>
    Array.from({ length: cols }, (_, c) => {
      const parent = range.getCell(r, c).getSpillParentOrNullObject();
      parent.load('address');
      return parent;
    }),
  );
  await context.sync();
  return parents.map((row, r) =>
    row.map((parent, c) => {
      if (parent.isNullObject) return false;
      const anchor = parseAddress(parent.address);
      return anchor.startRow !== startRow + r || anchor.startCol !== startCol + c;
    }),
  );
}

export type EnteredCells = BeforeWrite & {
  /** The cells as they have to be entered to become the same again. */
  cells: CellValue[][];
};

/**
 * Everything Undo needs to know about the cells of `range`; syncs. Reads four
 * properties of each cell, so only for the small writes that can be undone.
 * `address` is loaded too.
 */
export async function readEnteredCells(context: Excel.RequestContext, range: Excel.Range): Promise<EnteredCells> {
  range.load(['address', 'formulas', 'values', 'valueTypes', 'numberFormat']);
  await context.sync();
  const { values, valueTypes } = range;
  const formulas = range.formulas as CellValue[][];
  const numberFormats = range.numberFormat as string[][];
  const spilled = await spilledCells(context, range);
  const texts = formulas.map((row, r) =>
    row.map((formula, c) =>
      typeof formula === 'string' &&
      formula !== '' &&
      !spilled?.[r]![c] &&
      String(valueTypes[r]![c]) === 'String' &&
      formula === values[r]![c]
        ? formula
        : null,
    ),
  );
  const cells = formulas.map((row, r) =>
    row.map((formula, c) => {
      if (spilled?.[r]![c]) return '';
      const text = texts[r]![c];
      return typeof text === 'string' ? textAsShown(text, numberFormats[r]![c]!) : formula;
    }),
  );
  return { cells, texts, numberFormats };
}

/**
 * The formulas and constants of `range` and nothing else; syncs. For large
 * ranges: Excel on the web limits the size of an answer. `address` is loaded too.
 */
export async function readFormulas(context: Excel.RequestContext, range: Excel.Range): Promise<CellValue[][]> {
  range.load(['address', 'formulas']);
  await context.sync();
  return range.formulas as CellValue[][];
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
      format === written.numberFormats[r]?.[c] ? (record.before.numberFormats[r]?.[c] ?? format) : format,
    ),
  );
  const whileEntering = formats.map((row) => [...row]);
  const entered = before.map((row, r) =>
    row.map((cell, c) => {
      const isTextCell = formats[r]![c] === '@';
      const text = record.before.texts[r]?.[c];
      if (typeof text === 'string') {
        // In a cell formatted as text it goes in as it is. Everywhere else the
        // apostrophe keeps Excel from reading it as a number, a date or a formula.
        if (isTextCell && !/^[=']/.test(text)) return text;
        if (isTextCell) whileEntering[r]![c] = 'General';
        return `'${text}`;
      }
      // Anything entered into a cell formatted as text becomes a text; a
      // formula, a number or TRUE has to go in before that format does.
      if (isTextCell && cell !== '') whileEntering[r]![c] = 'General';
      return cell;
    }),
  );
  const same = (a: string[][], b: string[][]) => differingCells(a, b).length === 0;
  if (!same(whileEntering, now.numberFormats)) {
    range.numberFormat = whileEntering;
    await context.sync();
  }
  range.formulas = entered;
  loadStored(range);
  await context.sync();
  if (!same(range.numberFormat as string[][], formats)) {
    range.numberFormat = formats;
    await context.sync();
  }
}
