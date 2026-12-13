/**
 * Write-preview builder (spec §5): reads the CURRENT target values so the
 * Apply/Reject card can show a real before/after diff. ≤200 cells renders the
 * full grid; above that a summary line (reading thousands of cells to draw an
 * unreadable table helps nobody).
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
  parseAddress,
  rangeAddress,
  stripSheet,
  type CellValue,
  type TargetCheck,
  type WritePreview,
} from '@breeze/office-addin-core';
import { addressDims, optionalString, requireCellMatrix, requireString, resolveSheet } from '../tools/helpers';

export type { WritePreview };

export const PREVIEW_GRID_CELL_CAP = 200;

type SheetTarget = {
  /** Sheet-qualified address of the range the card describes. */
  qualified: string;
  /** Pins the executed write (and its revert) to this sheet. */
  targetInput: { sheetId: string; sheetName: string };
  targetCheck: TargetCheck;
  values?: CellValue[][];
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

/**
 * Resolve the sheet the write will target, now: the sheet named in the input,
 * else the sheet in the address, else the active sheet. `readValues` also
 * reads the range's current values (grid previews).
 */
async function captureSheetTarget(
  input: Record<string, unknown>,
  address: string,
  dims: { rows: number; cols: number } | null,
  readValues: boolean,
): Promise<SheetTarget> {
  return Excel.run(async (context) => {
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
    range.load(readValues ? ['address', 'values'] : ['address']);
    await context.sync();
    return {
      qualified: range.address,
      targetInput: { sheetId: sheet.id, sheetName: sheet.name },
      targetCheck: sheetStillExists(sheet.id, sheet.name, sheet.position),
      ...(readValues ? { values: range.values as CellValue[][] } : {}),
    };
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

export async function buildWritePreview(
  toolName: string,
  input: Record<string, unknown>,
): Promise<WritePreview> {
  switch (toolName) {
    case 'write_range': {
      const address = requireString(input, 'address');
      const after = requireCellMatrix(input, 'cells');
      const rows = after.length;
      const cols = after[0]!.length;
      const large = rows * cols > PREVIEW_GRID_CELL_CAP;
      const { qualified, targetInput, targetCheck, values } = await captureSheetTarget(
        input,
        address,
        { rows, cols },
        !large,
      );
      if (large)
        return {
          kind: 'summary',
          toolName,
          target: qualified,
          description: `Write ${rows}×${cols} cells (${rows * cols} cells) starting at ${qualified}`,
          targetInput,
          targetCheck,
        };
      const before = values ?? [];
      return {
        kind: 'grid',
        toolName,
        target: qualified,
        before,
        after,
        changedCount: diffCount(before, after),
        targetInput,
        targetCheck,
      };
    }
    case 'insert_formula': {
      const address = requireString(input, 'address');
      const formula = requireString(input, 'formula');
      const { rows, cols } = addressDims(address);
      const large = rows * cols > PREVIEW_GRID_CELL_CAP;
      const { qualified, targetInput, targetCheck, values } = await captureSheetTarget(
        input,
        address,
        { rows, cols },
        !large,
      );
      if (large)
        return {
          kind: 'summary',
          toolName,
          target: qualified,
          description: `Fill ${qualified} (${rows * cols} cells) with the formula ${formula}`,
          targetInput,
          targetCheck,
        };
      const after: CellValue[][] = Array.from({ length: rows }, () =>
        Array.from({ length: cols }, () => formula),
      );
      const before = values ?? [];
      return {
        kind: 'grid',
        toolName,
        target: qualified,
        before,
        after,
        changedCount: diffCount(before, after),
        targetInput,
        targetCheck,
      };
    }
    case 'create_sheet': {
      const name = requireString(input, 'name');
      return { kind: 'summary', toolName, target: name, description: `Create a new sheet named "${name}"` };
    }
    case 'format_range': {
      const address = requireString(input, 'address');
      const format = input.format;
      const keys =
        format && typeof format === 'object' && !Array.isArray(format)
          ? Object.keys(format as object).join(', ')
          : '';
      const { qualified, targetInput, targetCheck } = await captureSheetTarget(input, address, null, false);
      return {
        kind: 'summary',
        toolName,
        target: qualified,
        description: `Apply formatting (${keys || 'none'}) to ${qualified}`,
        targetInput,
        targetCheck,
      };
    }
    case 'create_table': {
      const address = requireString(input, 'address');
      const { qualified, targetInput, targetCheck } = await captureSheetTarget(input, address, null, false);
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
            return `${agg}(${field})`;
          })
        : [];
      const parts = [
        `rows=${rows.join(', ') || '—'}`,
        ...(columns.length ? [`columns=${columns.join(', ')}`] : []),
        `values=${values.join(', ') || '—'}`,
      ];
      // The executor puts the pivot on the SOURCE range's sheet.
      const source = await captureSheetTarget(input, sourceAddress, null, false);
      const destination = `${source.qualified.slice(0, source.qualified.lastIndexOf('!') + 1)}${stripSheet(destinationAddress)}`;
      return {
        kind: 'summary',
        toolName,
        target: destination,
        description: `PivotTable from ${source.qualified} → ${parts.join('; ')}`,
        targetInput: source.targetInput,
        targetCheck: source.targetCheck,
      };
    }
    case 'create_chart': {
      const sourceAddress = requireString(input, 'sourceAddress');
      const chartType = requireString(input, 'chartType');
      const title = optionalString(input, 'title');
      const { qualified, targetInput, targetCheck } = await captureSheetTarget(input, sourceAddress, null, false);
      return {
        kind: 'summary',
        toolName,
        target: qualified,
        description: `Create a ${chartType} chart from ${qualified}${title ? ` titled "${title}"` : ''}`,
        targetInput,
        targetCheck,
      };
    }
    case 'clear_range': {
      const address = requireString(input, 'address');
      const what =
        input.what === 'formats' || input.what === 'all' ? (input.what as string) : 'contents';
      const { qualified, targetInput, targetCheck } = await captureSheetTarget(input, address, null, false);
      return {
        kind: 'summary',
        toolName,
        target: qualified,
        description: `Clear ${what} of ${qualified}`,
        targetInput,
        targetCheck,
      };
    }
    case 'sort_range': {
      const address = requireString(input, 'address');
      const cols = Array.isArray(input.columns) ? input.columns.length : 0;
      const plural = cols === 1 ? 'column' : 'columns';
      const { qualified, targetInput, targetCheck } = await captureSheetTarget(input, address, null, false);
      return {
        kind: 'summary',
        toolName,
        target: qualified,
        description: `Sort ${qualified} by ${cols} ${plural}`,
        targetInput,
        targetCheck,
      };
    }
    default:
      return { kind: 'summary', toolName, target: '', description: `Run ${toolName}` };
  }
}
