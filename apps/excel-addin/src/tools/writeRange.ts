import { parseAddress, rangeAddress, stripSheet } from '@breeze/office-addin-core';
import {
  addressDims,
  assertCellCap,
  optionalString,
  requireCellMatrix,
  requireString,
  resolveSheet,
  ToolInputError,
} from './helpers';
import { loadStored, storedCells, undoRecordOf, undoWrite } from './undo';

/**
 * MUTATING — only ever invoked through the approval store (Task 8).
 * A single-cell address acts as an anchor: the full matrix writes from there.
 * A multi-cell address must match the matrix dimensions exactly.
 * With the undo record of a change that was applied, this is its Undo (undo.ts).
 */
export async function writeRange(input: Record<string, unknown>): Promise<unknown> {
  const address = requireString(input, 'address');
  const sheetName = optionalString(input, 'sheetName');
  const values = requireCellMatrix(input, 'cells');
  const { rows, cols } = addressDims(address);
  const isAnchor = rows === 1 && cols === 1;
  if (!isAnchor && (rows !== values.length || cols !== values[0]!.length))
    throw new ToolInputError(
      `cells is ${values.length}x${values[0]!.length} but ${stripSheet(address)} is ${rows}x${cols}`,
    );
  assertCellCap(values.length, values[0]!.length, `Write to ${address}`);
  const undo = undoRecordOf(input);
  const undoing = undo?.written !== undefined;
  if (undo && undoing) {
    if (undo.running) throw new ToolInputError('This change is being undone already.');
    undo.running = true;
  }
  try {
    return await Excel.run(async (context) => {
      const sheet = await resolveSheet(context, sheetName, address, optionalString(input, 'sheetId'));
      const parsed = parseAddress(stripSheet(address));
      const target = rangeAddress(parsed.startRow, parsed.startCol, values.length, values[0]!.length);
      const range = sheet.getRange(target);
      if (undo && undoing) {
        await undoWrite(context, range, values, undo);
      } else {
        range.values = values;
        range.load('address');
        if (undo) loadStored(range);
        await context.sync();
        if (undo) undo.written = storedCells(range);
      }
      return { address: range.address, rowsWritten: values.length, columnsWritten: values[0]!.length };
    });
  } finally {
    if (undo) undo.running = false;
  }
}
