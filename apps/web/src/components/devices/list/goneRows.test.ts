import { describe, expect, it } from 'vitest';
import { goneRows } from './goneRows';

const page = (total: number | null, ...rowIds: string[]) => ({ total, rowIds });

describe('goneRows', () => {
  it('a row that left a list which fits on one page is gone', () => {
    expect(goneRows(page(3, 'a', 'b', 'c'), { ...page(2, 'a', 'c'), page: 1 }, [])).toEqual(['b']);
  });

  it('a row that left while the total fell by it is gone, and the one that moved in is not asked about', () => {
    expect(goneRows(page(80, 'a', 'b'), { ...page(79, 'a', 'c'), page: 1 }, [])).toEqual(['b']);
  });

  it('a row that another one pushed to the next page is not gone', () => {
    expect(goneRows(page(80, 'a', 'b'), { ...page(80, 'x', 'a'), page: 1 }, [])).toEqual([]);
    expect(goneRows(page(80, 'a', 'b'), { ...page(null, 'x', 'a'), page: 1 }, [])).toEqual([]);
  });

  it('the first row of a later page can have moved to the page before', () => {
    expect(goneRows(page(80, 'a', 'b', 'c'), { ...page(79, 'b', 'c', 'd'), page: 2 }, [])).toEqual([]);
    expect(goneRows(page(80, 'a', 'b', 'c'), { ...page(79, 'a', 'c', 'd'), page: 2 }, [])).toEqual(['b']);
  });

  it('a row between two that are still there is gone, also when another one came in its place', () => {
    expect(goneRows(page(80, 'a', 'b', 'c'), { ...page(80, 'a', 'c', 'd'), page: 1 }, [])).toEqual(['b']);
    expect(goneRows(page(80, 'a', 'b', 'c', 'd'), { ...page(80, 'b', 'd', 'e'), page: 2 }, [])).toEqual(['c']);
  });

  it('a row an action was run on is gone once it is not read again', () => {
    expect(goneRows(page(80, 'a', 'b'), { ...page(80, 'a', 'c'), page: 2 }, ['b'])).toEqual(['b']);
    expect(goneRows(page(80, 'a', 'b'), { ...page(80, 'a', 'b'), page: 2 }, ['b'])).toEqual([]);
  });
});
