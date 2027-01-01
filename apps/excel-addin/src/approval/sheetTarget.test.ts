/**
 * A write that names no sheet lands on the sheet that was active when the
 * change was PROPOSED (the one the card shows), not on whichever sheet is
 * active when Apply is pressed; Revert acts on that same sheet; and a sheet
 * deleted in between makes Apply refuse instead of writing elsewhere.
 * Exercised end to end through the core ApprovalStore with the real Excel
 * preview builder and tool layer.
 */
import { describe, expect, it, vi } from 'vitest';
import { ApprovalStore, type ToolResultBody } from '@breeze/office-addin-core';
import { getOfficeMock } from '../__tests__/officeMock';
import { executeTool } from '../tools/dispatcher';
import { buildWritePreview } from './buildPreview';

function makeStore() {
  const postToolResult = vi.fn<(result: ToolResultBody) => Promise<void>>(async () => undefined);
  const store = new ApprovalStore({
    postToolResult,
    execute: (toolName, input) => executeTool(toolName, input),
    buildPreview: buildWritePreview,
  });
  return { store, postToolResult };
}

function request(toolUseId: string, toolName: string, input: Record<string, unknown>) {
  return { type: 'tool_request' as const, toolUseId, toolName, input, mutating: true };
}

describe('Excel writes go to the sheet shown on the card', () => {
  it('write_range: Apply after switching sheets writes the proposed sheet, and Revert restores that sheet', async () => {
    const mock = getOfficeMock();
    mock.addSheet('Sheet2');
    mock.setValues('Sheet1', 'B2', [['one']]);
    mock.setValues('Sheet2', 'B2', [['two']]);
    const { store, postToolResult } = makeStore();

    await store.enqueue(request('tu-1', 'write_range', { address: 'B2', cells: [['new']] }));
    expect(store.getPending()[0]!.preview.target).toBe('Sheet1!B2');

    mock.activate('Sheet2');
    await store.apply('tu-1');

    expect(postToolResult).toHaveBeenCalledWith(expect.objectContaining({ toolUseId: 'tu-1', status: 'success' }));
    expect(mock.getValues('Sheet1', 'B2')).toEqual([['new']]);
    expect(mock.getValues('Sheet2', 'B2')).toEqual([['two']]);

    await store.revertChange(store.getAppliedChanges()[0]!.id);
    expect(store.getAppliedChanges()[0]!.reverted).toBe(true);
    expect(mock.getValues('Sheet1', 'B2')).toEqual([['one']]);
    expect(mock.getValues('Sheet2', 'B2')).toEqual([['two']]);
  });

  it('Revert after a rename restores nothing, and never touches a new sheet given the old name', async () => {
    const mock = getOfficeMock();
    mock.setValues('Sheet1', 'A1', [['before']]);
    const { store } = makeStore();
    await store.enqueue(request('tu-r', 'write_range', { address: 'A1', cells: [['after']] }));
    await store.apply('tu-r');

    mock.renameSheet('Sheet1', 'Archive');
    mock.addSheet('Sheet1');
    mock.setValues('Sheet1', 'A1', [['unrelated']]);
    await store.revertChange(store.getAppliedChanges()[0]!.id);

    expect(store.getAppliedChanges()[0]!.reverted).toBe(false);
    // The refusal is shown on the entry, not dropped silently.
    expect(store.getAppliedChanges()[0]!.revertError).toMatch(/no longer exists/);
    expect(mock.getValues('Archive', 'A1')).toEqual([['after']]);
    expect(mock.getValues('Sheet1', 'A1')).toEqual([['unrelated']]);
  });

  it('a sheet named in the input is pinned: a rename before Apply refuses, and no sheet given the old name is written', async () => {
    const mock = getOfficeMock();
    mock.addSheet('Data');
    const { store, postToolResult } = makeStore();
    await store.enqueue(request('tu-n', 'write_range', { address: 'C3', sheetName: 'Data', cells: [[7]] }));
    expect(store.getPending()[0]!.preview.target).toBe('Data!C3');

    mock.renameSheet('Data', 'Old data');
    mock.addSheet('Data');
    await store.apply('tu-n');

    expect(postToolResult).toHaveBeenCalledWith(expect.objectContaining({ toolUseId: 'tu-n', status: 'error' }));
    expect(mock.getValues('Old data', 'C3')).toEqual([['']]);
    expect(mock.getValues('Data', 'C3')).toEqual([['']]);
  });

  it('refuses Apply when the proposed sheet was deleted and a new sheet took its id', async () => {
    const mock = getOfficeMock();
    const proposedId = mock.sheet('Sheet1').id;
    mock.addSheet('Sheet2');
    const { store, postToolResult } = makeStore();
    await store.enqueue(request('tu-reuse', 'write_range', { address: 'B2', cells: [['x']] }));

    mock.deleteSheet('Sheet1');
    mock.addSheet('Sheet3', { id: proposedId });
    await store.apply('tu-reuse');

    expect(mock.getValues('Sheet3', 'B2')).toEqual([['']]);
    expect(mock.getValues('Sheet2', 'B2')).toEqual([['']]);
    expect(store.getAppliedChanges()).toEqual([]);
    const posted = postToolResult.mock.calls[0]![0];
    expect(posted).toMatchObject({ toolUseId: 'tu-reuse', status: 'error' });
    expect((posted.output as { error: string }).error).toContain('Sheet1');
  });

  it('refuses Apply when a new sheet took the proposed id and the proposed name', async () => {
    const mock = getOfficeMock();
    mock.addSheet('Sheet2');
    const proposedId = mock.sheet('Sheet2').id;
    const { store, postToolResult } = makeStore();
    await store.enqueue(request('tu-reuse-n', 'write_range', { address: 'B2', sheetName: 'Sheet2', cells: [['x']] }));

    mock.deleteSheet('Sheet2');
    mock.addSheet('Sheet0');
    mock.addSheet('Sheet2', { id: proposedId });
    // Same id and name, but the new sheet sits at a different tab position.
    await store.apply('tu-reuse-n');

    expect(mock.getValues('Sheet2', 'B2')).toEqual([['']]);
    expect(postToolResult).toHaveBeenCalledWith(expect.objectContaining({ toolUseId: 'tu-reuse-n', status: 'error' }));
  });

  it('Revert writes nothing when the sheet was deleted and a new sheet took its id', async () => {
    const mock = getOfficeMock();
    mock.setValues('Sheet1', 'A1', [['before']]);
    const proposedId = mock.sheet('Sheet1').id;
    const { store } = makeStore();
    await store.enqueue(request('tu-rv', 'write_range', { address: 'A1', cells: [['after']] }));
    await store.apply('tu-rv');

    mock.addSheet('Keep');
    mock.deleteSheet('Sheet1');
    mock.addSheet('Sheet7', { id: proposedId });
    mock.setValues('Sheet7', 'A1', [['unrelated']]);
    await store.revertChange(store.getAppliedChanges()[0]!.id);

    expect(store.getAppliedChanges()[0]!.reverted).toBe(false);
    expect(mock.getValues('Sheet7', 'A1')).toEqual([['unrelated']]);
  });

  it('refuses Apply when the proposed sheet was deleted, and writes nothing anywhere', async () => {
    const mock = getOfficeMock();
    mock.addSheet('Sheet2');
    const { store, postToolResult } = makeStore();
    await store.enqueue(request('tu-d', 'write_range', { address: 'B2', cells: [['x']] }));

    mock.deleteSheet('Sheet1');
    mock.activate('Sheet2');
    await store.apply('tu-d');

    expect(mock.getValues('Sheet2', 'B2')).toEqual([['']]);
    expect(store.getAppliedChanges()).toEqual([]);
    const posted = postToolResult.mock.calls[0]![0];
    expect(posted).toMatchObject({ toolUseId: 'tu-d', status: 'error' });
    const error = (posted.output as { error: string }).error;
    expect(error).toContain('Sheet1');
    expect(error).toMatch(/no longer exists/i);
    expect(error).toMatch(/propose/i);
  });

  it('Auto-apply writes the sheet active when the change arrived', async () => {
    const mock = getOfficeMock();
    mock.addSheet('Sheet2');
    const { store } = makeStore();
    store.setAutoApply(true);
    // The user switches sheets after the change arrived, before the write runs.
    const pending = store.enqueue(request('tu-a', 'write_range', { address: 'D4', cells: [['auto']] }));
    mock.activate('Sheet2');
    await pending;
    expect(mock.getValues('Sheet1', 'D4')).toEqual([['auto']]);
    expect(mock.getValues('Sheet2', 'D4')).toEqual([['']]);
  });

  describe('every Excel write tool that targets a sheet', () => {
    const cases: Array<{ tool: string; input: Record<string, unknown>; target: string; landed: () => void }> = [
      {
        tool: 'insert_formula',
        input: { address: 'E1', formula: '=1+1' },
        target: 'Sheet1!E1',
        landed: () => {
          expect(getOfficeMock().sheet('Sheet1').formulas.size).toBe(1);
          expect(getOfficeMock().sheet('Sheet2').formulas.size).toBe(0);
        },
      },
      {
        tool: 'format_range',
        input: { address: 'A1', format: { bold: true } },
        target: 'Sheet1!A1',
        landed: () => {
          expect(getOfficeMock().sheet('Sheet1').formatAt('A1')).toMatchObject({ bold: true });
          expect(getOfficeMock().sheet('Sheet2').formatAt('A1')).toBeUndefined();
        },
      },
      {
        tool: 'clear_range',
        input: { address: 'A1' },
        target: 'Sheet1!A1',
        landed: () => {
          expect(getOfficeMock().getValues('Sheet1', 'A1')).toEqual([['']]);
          expect(getOfficeMock().getValues('Sheet2', 'A1')).toEqual([['keep']]);
        },
      },
      {
        tool: 'sort_range',
        input: { address: 'A1:A2', columns: [{ column: 0, ascending: true }] },
        target: 'Sheet1!A1:A2',
        landed: () => {
          expect(getOfficeMock().getValues('Sheet1', 'A1:A2')).toEqual([['a'], ['b']]);
          expect(getOfficeMock().getValues('Sheet2', 'A1:A2')).toEqual([['keep'], ['also']]);
        },
      },
      {
        tool: 'create_table',
        input: { address: 'A1:A2' },
        target: 'Sheet1!A1:A2',
        landed: () => {
          expect(getOfficeMock().tables.map((t) => t.address)).toEqual(['Sheet1!A1:A2']);
        },
      },
      {
        tool: 'create_chart',
        input: { sourceAddress: 'A1:A2', chartType: 'line' },
        target: 'Sheet1!A1:A2',
        landed: () => {
          expect(getOfficeMock().charts.map((c) => c.sheetName)).toEqual(['Sheet1']);
        },
      },
      {
        tool: 'create_pivot_table',
        input: { sourceAddress: 'A1:A2', destinationAddress: 'H1', rows: ['b'], values: [{ field: 'b' }] },
        target: 'Sheet1!H1',
        landed: () => {
          expect(getOfficeMock().pivotTables.map((p) => p.sheetName)).toEqual(['Sheet1']);
        },
      },
      {
        tool: 'write_range',
        input: { address: 'A1', cells: Array.from({ length: 30 }, () => Array.from({ length: 10 }, () => 'x')) },
        target: 'Sheet1!A1:J30',
        landed: () => {
          expect(getOfficeMock().getValues('Sheet1', 'J30')).toEqual([['x']]);
          expect(getOfficeMock().getValues('Sheet2', 'J30')).toEqual([['']]);
        },
      },
    ];

    for (const c of cases) {
      it(`${c.tool}: the card names the sheet, and Apply after a sheet switch lands on it`, async () => {
        const mock = getOfficeMock();
        mock.setValues('Sheet1', 'A1', [['b'], ['a']]);
        mock.addSheet('Sheet2');
        mock.setValues('Sheet2', 'A1', [['keep'], ['also']]);
        const { store, postToolResult } = makeStore();

        await store.enqueue(request(`tu-${c.tool}`, c.tool, c.input));
        const preview = store.getPending()[0]!.preview;
        expect(preview.target).toBe(c.target);
        expect(preview.targetInput).toMatchObject({ sheetId: mock.sheet('Sheet1').id, sheetName: 'Sheet1' });

        mock.activate('Sheet2');
        await store.apply(`tu-${c.tool}`);
        expect(postToolResult).toHaveBeenCalledWith(
          expect.objectContaining({ toolUseId: `tu-${c.tool}`, status: 'success' }),
        );
        c.landed();
      });
    }
  });

  it('create_sheet names its own target and is not pinned to a sheet', async () => {
    const preview = await buildWritePreview('create_sheet', { name: 'Report' });
    expect(preview.target).toBe('Report');
    expect(preview.targetInput).toBeUndefined();
  });
});
