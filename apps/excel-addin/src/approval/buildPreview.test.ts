import { describe, expect, it } from 'vitest';
import { getOfficeMock } from '../__tests__/officeMock';
import { buildWritePreview, PREVIEW_GRID_CELL_CAP } from './buildPreview';

describe('buildWritePreview', () => {
  it('builds a before/after grid with changedCount for small write_range inputs', async () => {
    getOfficeMock().setValues('Sheet1', 'B2', [
      ['old', 'same'],
    ]);
    const preview = await buildWritePreview('write_range', {
      address: 'B2',
      cells: [['new', 'same']],
    });
    expect(preview).toMatchObject({
      kind: 'grid',
      toolName: 'write_range',
      target: 'Sheet1!B2:C2',
      before: [['old', 'same']],
      after: [['new', 'same']],
      changedCount: 1,
    });
  });

  it('above the grid cap shows every row before and after as text, and counts the formulas that go', async () => {
    const rows = 30;
    const cols = 10; // 300 cells > 200
    expect(rows * cols).toBeGreaterThan(PREVIEW_GRID_CELL_CAP);
    const mock = getOfficeMock();
    mock.setValues('Sheet1', 'A1', [['Region', 'Q1']]);
    mock.sheet('Sheet1').setFormula('B30', '=SUM(B2:B29)', 0);
    const preview = await buildWritePreview('write_range', {
      address: 'A1',
      cells: Array.from({ length: rows }, (_, r) => Array.from({ length: cols }, (_, c) => (r === 1 ? null : `r${r}c${c}`))),
    });
    expect(preview).toMatchObject({ kind: 'text', target: 'Sheet1!A1:J30' });
    const { before, after } = preview as { before: string; after: string };
    expect(before).toContain('Row 1: Region | Q1');
    expect(before).toContain('Rows 2–29: (empty)');
    expect(before).toContain('=SUM(B2:B29)');
    expect(after).toContain('300 cells');
    expect(after).toContain('1 formula is overwritten');
    expect(after).toContain('Row 1: r0c0 | r0c1');
    expect(after).toContain('Row 2: (empty)'); // null leaves the cell as it is
    expect(after).toContain('r29c9');
  });

  it('a formula over more than 200 cells shows what it overwrites', async () => {
    getOfficeMock().setValues('Sheet1', 'A7', [['old']]);
    const preview = await buildWritePreview('insert_formula', { address: 'A1:A300', formula: '=ROW()' });
    expect(preview).toMatchObject({ kind: 'text', target: 'Sheet1!A1:A300' });
    expect((preview as { before: string }).before).toContain('Row 7: old');
    expect((preview as { after: string }).after).toContain('=ROW()');
    expect((preview as { after: string }).after).toContain('300 cells');
  });

  it('previews insert_formula as a grid of the formula text', async () => {
    getOfficeMock().setValues('Sheet1', 'D1', [[5]]);
    const preview = await buildWritePreview('insert_formula', {
      address: 'D1',
      formula: '=SUM(A1:C1)',
    });
    expect(preview).toMatchObject({
      kind: 'grid',
      target: 'Sheet1!D1',
      before: [[5]],
      after: [['=SUM(A1:C1)']],
      changedCount: 1,
    });
  });

  it('summarizes create_sheet / format_range / create_table', async () => {
    const sheet = await buildWritePreview('create_sheet', { name: 'Report' });
    expect(sheet).toMatchObject({ kind: 'summary', target: 'Report' });
    const fmt = await buildWritePreview('format_range', {
      address: 'A1:B2',
      format: { bold: true },
    });
    expect(fmt).toMatchObject({ kind: 'summary', target: 'Sheet1!A1:B2' });
    expect((fmt as { description: string }).description).toContain('bold');
    const table = await buildWritePreview('create_table', { address: 'A1:C10' });
    expect(table).toMatchObject({ kind: 'summary', target: 'Sheet1!A1:C10' });
  });

  it('format_range says the values, not the names of the fields', async () => {
    const preview = await buildWritePreview('format_range', {
      address: 'A1:B2',
      format: {
        bold: true,
        italic: false,
        fontColor: '#FF0000',
        fillColor: '#FFFF00',
        fontSize: 14,
        numberFormat: '0.00%',
        borders: { edges: ['top', 'bottom'], style: 'continuous', color: '#000000' },
        alignment: { horizontal: 'center', wrapText: true },
        conditionalFormat: {
          type: 'cellValue',
          operator: 'between',
          formula1: '1',
          formula2: '5',
          format: { fillColor: '#00FF00' },
        },
      },
    });
    const { description } = preview as { description: string };
    for (const part of [
      'bold',
      'not italic',
      'font color #FF0000',
      'background color #FFFF00',
      'font size 14',
      'number format 0.00%',
      'top, bottom',
      '#000000',
      'centered',
      'wrap text',
      'between 1 and 5',
      '#00FF00',
    ])
      expect(description).toContain(part);
    expect(description).not.toMatch(/fontColor|fillColor|fontSize|numberFormat|wrapText|conditionalFormat/);
  });

  it('a change that the tool would refuse gets no card', async () => {
    const refused: Array<[string, Record<string, unknown>]> = [
      ['format_range', { address: 'A1', format: { bold: 'yes', sparkle: 1 } }],
      ['write_range', { address: 'A1:C3', cells: [[1, 2], [3, 4]] }],
      ['insert_formula', { address: 'A1', formula: 'SUM(A1)' }],
      ['clear_range', { address: 'A1', what: 'everything' }],
    ];
    for (const [tool, input] of refused) await expect(buildWritePreview(tool, input), tool).rejects.toThrow();
  });

  it('clear_range shows the contents that go', async () => {
    const mock = getOfficeMock();
    mock.setValues('Sheet1', 'B2', [['Total', 5]]);
    mock.sheet('Sheet1').setFormula('C3', '=C2*2', 10);
    const contents = await buildWritePreview('clear_range', { address: 'B2:C9' });
    expect(contents).toMatchObject({ kind: 'text', target: 'Sheet1!B2:C9' });
    expect((contents as { before: string }).before).toBe('Row 2: Total | 5\nRow 3:  | =C2*2\nRows 4–9: (empty)');
    expect((contents as { after: string }).after).toMatch(/formatting stays/);
    expect((contents as { after: string }).after).toMatch(/1 formula is removed/);
    const all = await buildWritePreview('clear_range', { address: 'B2:C9', what: 'all' });
    expect((all as { after: string }).after).toMatch(/without formatting/);
  });

  it('clear_range of formats only says that the contents stay', async () => {
    const preview = await buildWritePreview('clear_range', { address: 'B2:C9', what: 'formats' });
    expect(preview.kind).toBe('summary');
    expect((preview as { description: string }).description).toMatch(/contents stay/);
  });

  it('clear_range does not read more cells than a tool may', async () => {
    const preview = await buildWritePreview('clear_range', { address: 'A1:Z100000' });
    expect((preview as { before: string }).before).toMatch(/2600000 cells.*too many/i);
  });

  it('sort_range writes the letters of the columns, their order and the header row', async () => {
    const preview = await buildWritePreview('sort_range', {
      address: 'C5:F20',
      columns: [{ column: 1 }, { column: 3, ascending: false }],
      hasHeaders: true,
    });
    const { description } = preview as { description: string };
    expect(description).toContain('column D (ascending), then column F (descending)');
    expect(description).toContain('Row 5');
  });

  it('sort_range with a broken column list is refused before a card is shown', async () => {
    await expect(buildWritePreview('sort_range', { address: 'A1:B2', columns: [{ column: 'B' }] })).rejects.toThrow(/column/);
  });

  it('summarizes create_pivot_table with source, rows, and values', async () => {
    const pivot = await buildWritePreview('create_pivot_table', {
      sourceAddress: 'A1:F500',
      destinationAddress: 'H1',
      rows: ['Region'],
      columns: ['Quarter'],
      values: [{ field: 'Revenue', aggregation: 'sum' }, { field: 'Units' }],
    });
    expect(pivot).toMatchObject({ kind: 'summary', target: 'Sheet1!H1' });
    const desc = (pivot as { description: string }).description;
    expect(desc).toContain('A1:F500');
    expect(desc).toContain('Region');
    expect(desc).toContain('Revenue');
    expect(desc).toContain('sum of Revenue, sum of Units');
    expect(desc).not.toMatch(/rows=|values=/);
  });

  it('summarizes create_chart with type, source, and title', async () => {
    const chart = await buildWritePreview('create_chart', {
      sourceAddress: 'A1:D12',
      chartType: 'line',
      title: 'Quarterly revenue',
    });
    expect(chart).toMatchObject({ kind: 'summary', target: 'Sheet1!A1:D12' });
    const desc = (chart as { description: string }).description;
    expect(desc).toContain('line');
    expect(desc).toContain('A1:D12');
    expect(desc).toContain('Quarterly revenue');
  });
});
