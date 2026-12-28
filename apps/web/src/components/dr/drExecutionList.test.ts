import { describe, expect, it } from 'vitest';
import { appendExecutions, mergeRefreshed, refreshLimit, type ExecutionList } from './drExecutionList';

const row = (n: number) => ({ id: `e-${n}`, createdAt: new Date(Date.UTC(2026, 2, 1) + n * 1000).toISOString() });
const rows = (from: number, to: number) => Array.from({ length: from - to + 1 }, (_, index) => row(from - index));
const list = (entries: ReturnType<typeof row>[], nextCursor: string | null): ExecutionList<ReturnType<typeof row>> => ({
  rows: entries, hasMore: nextCursor !== null, nextCursor,
});

describe('the loaded execution list', () => {
  it('asks a refresh for all rows it holds, from 100 up to the most the API answers', () => {
    expect([0, 100, 150, 900].map(refreshLimit)).toEqual([100, 100, 150, 500]);
  });

  it('keeps the older rows, and where to go on, when a new execution moves the page', () => {
    expect(mergeRefreshed(list(rows(5, 1), 'after-1'), list(rows(6, 2), 'after-2'), 5)).toEqual(list(rows(6, 1), 'after-1'));
  });

  // The server words the same place differently in each answer; a page asked for from the old words still fits.
  it('keeps where to go on when the refresh ends at the same row', () => {
    const held = list(rows(5, 1), 'after-1');
    const refreshed = mergeRefreshed(held, list(rows(5, 1), 'after-1-again'), 5);
    expect(appendExecutions(refreshed, 'after-1', list([row(0)], null))).toEqual(list(rows(5, 0), null));
  });

  it('takes the fresh page alone when the two do not meet, or when it holds everything', () => {
    expect(mergeRefreshed(list(rows(5, 1), 'after-1'), list(rows(20, 16), 'after-16'), 5)).toEqual(list(rows(20, 16), 'after-16'));
    expect(mergeRefreshed(list(rows(5, 1), 'after-1'), list(rows(5, 3), null), 5)).toEqual(list(rows(5, 3), null));
    expect(mergeRefreshed(null, list(rows(2, 1), null), 5)).toEqual(list(rows(2, 1), null));
  });

  // A page shorter than asked for, with more to come, ended at the bound of the search.
  it.each([
    ['nothing', [], rows(5, 1)],
    ['a new one', rows(7, 7), [row(7), ...rows(5, 1)]],
    ['one of them again', rows(4, 4), rows(4, 1)],
    ['a time between them', [{ ...row(9), createdAt: row(3).createdAt }], [{ ...row(9), createdAt: row(3).createdAt }, ...rows(3, 1)]],
  ])('keeps the older rows when a refresh was cut short and found %s', (_case, fresh, expected) => {
    expect(mergeRefreshed(list(rows(5, 1), 'after-1'), list(fresh, 'stopped'), 100)).toEqual(list(expected, 'after-1'));
  });

  it('keeps the place it reached when no row was found on the way', () => {
    expect(mergeRefreshed(list([], 'far'), list([], 'near'), 100)).toEqual(list([], 'far'));
  });

  it('adds no row twice', () => {
    expect(appendExecutions(list(rows(5, 3), 'after-3'), 'after-3', list(rows(3, 1), null))).toEqual(list(rows(5, 1), null));
  });

  it('adds an older page only where it was asked for', () => {
    const held = list(rows(5, 3), 'after-3');
    expect(appendExecutions(held, 'after-3', list(rows(2, 1), null))).toEqual(list(rows(5, 1), null));
    expect(appendExecutions(held, 'after-9', list(rows(2, 1), null))).toBe(held);
  });
});
