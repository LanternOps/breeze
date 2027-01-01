import { stripSheet } from '@breeze/office-addin-core';
import { addressDims, assertCellCap, optionalString, requireString, resolveSheet, ToolInputError } from './helpers';
import { loadStored, storedCells, undoRecordOf } from './undo';

/**
 * MUTATING. D5: Office.js assigns the SAME formula text to every cell of the
 * target range (no relative-reference rewriting on assignment) — single-cell
 * targets behave exactly as expected; per-row formulas need one call per cell.
 */
export async function insertFormula(input: Record<string, unknown>): Promise<unknown> {
  const address = requireString(input, 'address');
  const formula = requireString(input, 'formula');
  const sheetName = optionalString(input, 'sheetName');
  if (!formula.startsWith('=')) throw new ToolInputError('formula must start with "="');
  const { rows, cols } = addressDims(address);
  assertCellCap(rows, cols, `Formula fill of ${address}`);
  const undo = undoRecordOf(input);
  return Excel.run(async (context) => {
    const sheet = await resolveSheet(context, sheetName, address, optionalString(input, 'sheetId'));
    const range = sheet.getRange(stripSheet(address));
    range.formulas = Array.from({ length: rows }, () => Array.from({ length: cols }, () => formula));
    range.load('address');
    if (undo) loadStored(range);
    await context.sync();
    if (undo) undo.written = storedCells(range);
    return { address: range.address, formula, cellCount: rows * cols };
  });
}
