/**
 * Undo puts back exactly what was in the cells: formulas as formulas,
 * constants with their type, empty cells empty. When the cells no longer hold
 * what the assistant wrote, the first press asks and a second one confirms.
 * Exercised through the core ApprovalStore with the real preview and tools.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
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

async function propose(store: ApprovalStore, toolName: string, input: Record<string, unknown>) {
  await store.enqueue({ type: 'tool_request', toolUseId: 'tu', toolName, input, mutating: true });
  return store.getPending()[0]!.preview;
}

async function write(store: ApprovalStore, toolName: string, input: Record<string, unknown>) {
  await propose(store, toolName, input);
  await store.apply('tu');
  return store.getAppliedChanges()[0]!.id;
}

const sheet = () => getOfficeMock().sheet('Sheet1');
const cells = (address: string) => getOfficeMock().getValues('Sheet1', address);
/** What the formula bar holds, cell by cell. */
async function entered(address: string) {
  return Excel.run(async (context) => {
    const range = context.workbook.worksheets.getItem('Sheet1').getRange(address);
    range.load('formulas');
    await context.sync();
    return range.formulas;
  });
}

afterEach(() => vi.useRealTimers());

describe('Undo in Excel', () => {
  it('puts a formula back as a formula', async () => {
    sheet().setValues('A1', [[20, 20, 2]]);
    sheet().setFormula('D1', '=SUM(A1:C1)', 42);
    const { store } = makeStore();
    const id = await write(store, 'write_range', { address: 'D1', cells: [[1]] });
    expect(await entered('D1')).toEqual([[1]]);

    await store.revertChange(id);
    expect(store.getAppliedChanges()[0]!.reverted).toBe(true);
    expect(await entered('D1')).toEqual([['=SUM(A1:C1)']]);
    expect(cells('D1')).toEqual([[42]]);
  });

  it('puts constants back with their type, and empty cells empty', async () => {
    const before = [[7, true, '007', '=not a formula', 'plain', '', '3 March', '-dash']];
    sheet().setValues('A1', before);
    const { store } = makeStore();
    const id = await write(store, 'write_range', { address: 'A1:H1', cells: [[1, 2, 3, 4, 5, 6, 7, 8]] });
    await store.revertChange(id);
    expect(cells('A1:H1')).toEqual(before);
    expect(sheet().formulas.size).toBe(0);
  });

  it('puts back a formula and a text in cells formatted as text', async () => {
    sheet().setValues('A1', [['', '0042']]);
    sheet().setFormula('A1', '=SUM(C1:C2)', 0);
    sheet().mergeFormat({ startRow: 0, startCol: 0, rows: 1, cols: 2 }, { numberFormat: '@' });
    const { store } = makeStore();
    const id = await write(store, 'write_range', { address: 'A1:B1', cells: [['x', 'y']] });
    await store.revertChange(id);
    expect(await entered('A1:B1')).toEqual([['=SUM(C1:C2)', '0042']]);
    expect(sheet().formatAt('A1')).toMatchObject({ numberFormat: '@' });
  });

  describe('a text in a cell formatted as text', () => {
    const A1 = { startRow: 0, startCol: 0, rows: 1, cols: 1 };
    const TEXTS = ['00123', '12345678901234567890', '3/4', '=x', "'quoted"];

    async function overwritten(text: string) {
      sheet().setValues('A1', [[text]]);
      sheet().mergeFormat(A1, { numberFormat: '@' });
      const { store } = makeStore();
      return { store, id: await write(store, 'write_range', { address: 'A1', cells: [[1]] }) };
    }

    it.each(TEXTS)('%s comes back as the same text', async (text) => {
      const { store, id } = await overwritten(text);
      await store.revertChange(id);
      expect(store.getAppliedChanges()[0]!.reverted).toBe(true);
      expect(cells('A1')).toEqual([[text]]);
      expect(sheet().formulas.size).toBe(0);
      expect(sheet().formatAt('A1')).toMatchObject({ numberFormat: '@' });
    });

    it.each(TEXTS)('%s stays a text when the person gave the cell a number format since', async (text) => {
      const { store, id } = await overwritten(text);
      sheet().mergeFormat(A1, { numberFormat: '0.00' });
      await store.revertChange(id);
      expect(store.getAppliedChanges()[0]!.reverted).toBe(true);
      expect(cells('A1')).toEqual([[text]]);
      expect(sheet().formulas.size).toBe(0);
      expect(sheet().formatAt('A1')).toMatchObject({ numberFormat: '0.00' });
    });

    it('stays a text when a later card changed the format', async () => {
      const { store, id } = await overwritten('00123');
      await write(store, 'format_range', { address: 'A1', format: { numberFormat: '0' } });
      await store.revertChange(id);
      expect(cells('A1')).toEqual([['00123']]);
      expect(sheet().formatAt('A1')).toMatchObject({ numberFormat: '0' });
    });
  });

  it('a text from an ordinary cell comes back without an apostrophe when the cell was formatted as text since', async () => {
    sheet().setValues('A1', [['007']]);
    const { store } = makeStore();
    const id = await write(store, 'write_range', { address: 'A1', cells: [['x']] });
    sheet().mergeFormat({ startRow: 0, startCol: 0, rows: 1, cols: 1 }, { numberFormat: '@' });
    await store.revertChange(id);
    expect(cells('A1')).toEqual([['007']]);
  });

  it('a number in a cell formatted as text stays a number', async () => {
    sheet().setValues('A1', [[5]]);
    sheet().mergeFormat({ startRow: 0, startCol: 0, rows: 1, cols: 1 }, { numberFormat: '@' });
    const { store } = makeStore();
    const id = await write(store, 'write_range', { address: 'A1', cells: [['x']] });
    await store.revertChange(id);
    expect(cells('A1')).toEqual([[5]]);
    expect(sheet().formatAt('A1')).toMatchObject({ numberFormat: '@' });
  });

  it('leaves the cells that a formula fills from above empty, so that it can fill them again', async () => {
    sheet().setFormula('A1', '=UNIQUE(C1:C9)', 'a');
    sheet().setValues('A2', [['b'], ['c']]);
    sheet().spilledFrom = new Map([['0,0', '0,0'], ['1,0', '0,0'], ['2,0', '0,0']]);
    const { store } = makeStore();
    const id = await write(store, 'write_range', { address: 'A1:A3', cells: [[1], [2], [3]] });
    expect(cells('A1:A3')).toEqual([[1], [2], [3]]);
    await store.revertChange(id);
    expect(await entered('A1:A3')).toEqual([['=UNIQUE(C1:C9)'], [''], ['']]);
  });

  it('works in an Excel that knows no spilled formulas', async () => {
    getOfficeMock().supportedApiSets.delete('1.12');
    sheet().setValues('A1', [['a']]);
    const { store } = makeStore();
    const id = await write(store, 'write_range', { address: 'A1', cells: [['x']] });
    await store.revertChange(id);
    expect(cells('A1')).toEqual([['a']]);
  });

  it('takes back the date format that the write gave the cell, and keeps a format the person chose', async () => {
    sheet().setValues('A1', [[5, 6]]);
    const { store } = makeStore();
    const id = await write(store, 'write_range', { address: 'A1:B1', cells: [['2026-01-05', '2026-01-06']] });
    expect(sheet().formatAt('A1')).toMatchObject({ numberFormat: 'yyyy-mm-dd' });
    sheet().mergeFormat({ startRow: 0, startCol: 1, rows: 1, cols: 1 }, { numberFormat: '0.00' });
    await store.revertChange(id);
    expect(cells('A1:B1')).toEqual([[5, 6]]);
    expect(sheet().formatAt('A1')).toMatchObject({ numberFormat: 'General' });
    expect(sheet().formatAt('B1')).toMatchObject({ numberFormat: '0.00' });
  });

  it('does not ask when Excel only stored the written text as a number', async () => {
    sheet().setValues('A1', [['old']]);
    const { store } = makeStore();
    const id = await write(store, 'write_range', { address: 'A1', cells: [['5']] });
    await store.revertChange(id);
    expect(cells('A1')).toEqual([['old']]);
  });

  it('works for insert_formula too', async () => {
    sheet().setFormula('D1', '=SUM(A1:C1)', 0);
    const { store } = makeStore();
    const id = await write(store, 'insert_formula', { address: 'D1', formula: '=SUM(A1:B1)' });
    expect(await entered('D1')).toEqual([['=SUM(A1:B1)']]);
    await store.revertChange(id);
    expect(await entered('D1')).toEqual([['=SUM(A1:C1)']]);
  });

  it('asks first when a cell was changed since, and a second press puts it back', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    sheet().setValues('A1', [['a', 'b']]);
    const { store } = makeStore();
    const id = await write(store, 'write_range', { address: 'A1:B1', cells: [['x', 'y']] });
    sheet().setValues('B1', [['mine']]);

    await store.revertChange(id);
    expect(cells('A1:B1')).toEqual([['x', 'mine']]);
    const asked = store.getAppliedChanges()[0]!;
    expect(asked.reverted).toBe(false);
    expect(asked.revertError).toMatch(/B1/);
    expect(asked.revertError).not.toMatch(/A1/);
    expect(asked.revertError).toMatch(/press undo again/i);

    vi.advanceTimersByTime(2000);
    await store.revertChange(id);
    expect(cells('A1:B1')).toEqual([['a', 'b']]);
    expect(store.getAppliedChanges()[0]!.reverted).toBe(true);
  });

  it('a double click does not answer the question', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    sheet().setValues('A1', [['a']]);
    const { store } = makeStore();
    const id = await write(store, 'write_range', { address: 'A1', cells: [['x']] });
    sheet().setValues('A1', [['mine']]);
    await Promise.all([store.revertChange(id), store.revertChange(id)]);
    await store.revertChange(id);
    expect(cells('A1')).toEqual([['mine']]);
    expect(store.getAppliedChanges()[0]!.revertError).toMatch(/press undo again/i);
  });

  it('asks again when the cell was changed once more after the question', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    sheet().setValues('A1', [['a']]);
    const { store } = makeStore();
    const id = await write(store, 'write_range', { address: 'A1', cells: [['x']] });
    sheet().setValues('A1', [['mine']]);
    await store.revertChange(id);
    sheet().setValues('A1', [['mine, longer']]);
    vi.advanceTimersByTime(2000);
    await store.revertChange(id);
    expect(cells('A1')).toEqual([['mine, longer']]);
  });

  it('a double click on an unchanged cell undoes once and ends as reverted', async () => {
    sheet().setValues('A1', [['a']]);
    const { store } = makeStore();
    const id = await write(store, 'write_range', { address: 'A1', cells: [['x']] });
    await Promise.all([store.revertChange(id), store.revertChange(id)]);
    expect(cells('A1')).toEqual([['a']]);
    expect(store.getAppliedChanges()[0]).toMatchObject({ reverted: true });
    expect(store.getAppliedChanges()[0]!.revertError).toBeUndefined();
  });
});

describe('what the card shows is what is overwritten', () => {
  it('the card carries the formula, not its result', async () => {
    sheet().setFormula('D1', '=SUM(A1:C1)', 42);
    const preview = await propose(makeStore().store, 'write_range', { address: 'D1', cells: [[1]] });
    expect(preview).toMatchObject({ kind: 'grid', before: [['=SUM(A1:C1)']], after: [[1]], changedCount: 1 });
  });

  it('a null cell is left alone by Excel, so the card shows it unchanged', async () => {
    sheet().setValues('A1', [['keep', 'b']]);
    const { store } = makeStore();
    const preview = await propose(store, 'write_range', { address: 'A1:B1', cells: [[null, 'x']] });
    expect(preview).toMatchObject({ after: [['keep', 'x']], changedCount: 1 });
    await store.apply('tu');
    expect(cells('A1:B1')).toEqual([['keep', 'x']]);
  });

  it('refuses Apply when a cell was changed after the card was made', async () => {
    sheet().setValues('A1', [['seen']]);
    const { store, postToolResult } = makeStore();
    await propose(store, 'write_range', { address: 'A1', cells: [['x']] });
    sheet().setValues('A1', [['typed since']]);
    await store.apply('tu');
    expect(cells('A1')).toEqual([['typed since']]);
    expect(postToolResult.mock.calls[0]![0]).toMatchObject({ status: 'error' });
  });
});

describe('how much is read from the sheet', () => {
  /** Every cell property asked for, over all reads of ranges so far. */
  const loaded = () =>
    new Set(
      getOfficeMock()
        .loadCalls.filter((call) => call.target.startsWith('range:'))
        .flatMap((call) => call.props as string | string[]),
    );
  const column = (rows: number) => Array.from({ length: rows }, () => ['x']);

  it.each([
    ['write_range', { address: 'A1:A201', cells: column(201) }],
    ['insert_formula', { address: 'A1:A201', formula: '=1' }],
    ['clear_range', { address: 'A1:A201' }],
  ])('%s over more than 200 cells reads only the formulas, for the card and again at Apply', async (toolName, input) => {
    sheet().setValues('A1', [['007'], ['old']]);
    sheet().setFormula('A3', '=SUM(C1:C2)', 0);
    const { store, postToolResult } = makeStore();
    const preview = await propose(store, toolName, input);
    expect(preview).toMatchObject({ kind: 'text', before: expect.stringContaining('Row 1: 007\nRow 2: old\nRow 3: =SUM(C1:C2)') });
    expect((preview as { after: string }).after).toMatch(/1 formula is/);
    await store.apply('tu');
    expect(postToolResult.mock.calls[0]![0]).toMatchObject({ status: 'success' });
    expect([...loaded()].sort()).toEqual(['address', 'formulas']);
  });

  it('still refuses a large write when a cell was changed after the card was made', async () => {
    const { store } = makeStore();
    await propose(store, 'write_range', { address: 'A1:A201', cells: column(201) });
    sheet().setValues('A150', [['typed since']]);
    await store.apply('tu');
    expect(cells('A149:A150')).toEqual([[''], ['typed since']]);
  });
});
