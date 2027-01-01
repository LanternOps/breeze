import { describe, expect, it, vi } from 'vitest';
import { captureWorkbookContext, captureWorkbookName } from './captureContext';
import { getOfficeMock } from '../__tests__/officeMock';
import type { WorkbookContext } from '@breeze/office-addin-core';

const SELECTION_CONTEXT: WorkbookContext = {
  kind: 'selection',
  address: 'Sheet1!B2:C3',
  sheetName: 'Sheet1',
  cells: [
    ['Region', 'Q1'],
    ['EMEA', 1200],
  ],
};

describe('captureWorkbookContext', () => {
  it("'selection' captures the pinned payload shape from the live selection", async () => {
    const mock = getOfficeMock();
    mock.setValues('Sheet1', 'B2', [
      ['Region', 'Q1'],
      ['EMEA', 1200],
    ]);
    mock.select('Sheet1!B2:C3');
    await expect(captureWorkbookContext('selection')).resolves.toEqual(SELECTION_CONTEXT);
  });

  it("'sheet' captures the used range of the active sheet; 'none' sends kind only", async () => {
    const mock = getOfficeMock();
    mock.setValues('Sheet1', 'A1', [['x', 'y']]);
    await expect(captureWorkbookContext('sheet')).resolves.toEqual({
      kind: 'sheet',
      sheetName: 'Sheet1',
      address: 'Sheet1!A1:B1',
      cells: [['x', 'y']],
    });
    await expect(captureWorkbookContext('none')).resolves.toEqual({ kind: 'none' });
  });
});

describe('a range that is too large for one message', () => {
  // 10 001 cells; 5 001 rows; 501 columns. The server takes 5 000 rows of 500.
  it.each(['Sheet1!A1:A10001', 'Sheet1!A1:A5001', 'Sheet1!A1:SG1'])(
    'sends the address of %s alone, says so, and never reads the values',
    async (address) => {
      const mock = getOfficeMock();
      const readValues = vi.spyOn(mock.sheet('Sheet1'), 'getValues');
      mock.select(address);
      await expect(captureWorkbookContext('selection')).resolves.toEqual({
        kind: 'selection',
        address,
        sheetName: 'Sheet1',
        tooLarge: true,
      });
      expect(readValues).not.toHaveBeenCalled();
    },
  );

  it('does the same for the whole sheet', async () => {
    const mock = getOfficeMock();
    mock.setValues('Sheet1', 'A1', [['first']]);
    mock.setValues('Sheet1', 'A5001', [['last']]);
    await expect(captureWorkbookContext('sheet')).resolves.toEqual({
      kind: 'sheet',
      sheetName: 'Sheet1',
      address: 'Sheet1!A1:A5001',
      tooLarge: true,
    });
  });

  it('sends the cells of the largest range that fits', async () => {
    const mock = getOfficeMock();
    mock.select('Sheet1!A1:B5000');
    const sent = await captureWorkbookContext('selection');
    expect(sent?.cells).toHaveLength(5000);
    expect(sent?.tooLarge).toBeUndefined();
  });
});

describe('captureWorkbookName', () => {
  it('reads the open workbook file name', async () => {
    const mock = getOfficeMock();
    mock.workbookName = 'Q3 Budget.xlsx';
    await expect(captureWorkbookName()).resolves.toBe('Q3 Budget.xlsx');
  });
});
