import { describe, expect, it } from 'vitest';
import { appendExecutions, mergeRefreshed, refreshLimit, settleRows, type ExecutionList } from './drExecutionList';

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

  it('stays read to the end when new executions push the oldest out of the refresh', () => {
    expect(mergeRefreshed(list(rows(5, 1), null), list(rows(7, 3), 'after-3'), 5)).toEqual(list(rows(7, 1), null));
    expect(mergeRefreshed(list(rows(5, 1), null), list(rows(20, 16), 'after-16'), 5)).toEqual(list(rows(20, 16), 'after-16'));
  });

  // An older run can come into a filtered list behind its last row, and no row on screen tells.
  it('goes on from the fresh cursor when a list read to its end has nothing behind the refresh, which knows of more', () => {
    expect(mergeRefreshed(list(rows(5, 1), null), list(rows(5, 1), 'after-1'), 5)).toEqual(list(rows(5, 1), 'after-1'));
    expect(mergeRefreshed(list(rows(5, 1), null), list(rows(5, 1), 'stopped'), 100)).toEqual(list(rows(5, 1), 'stopped'));
  });

  // Such a search stops at the same place each time: the end would be taken back every few seconds.
  it('keeps the end when an automatic refresh only stopped searching before it', () => {
    expect(mergeRefreshed(list(rows(5, 1), null), list(rows(5, 1), 'stopped'), 100, true)).toEqual(list(rows(5, 1), null));
    expect(mergeRefreshed(list(rows(5, 1), null), list(rows(5, 1), 'after-1'), 5, true)).toEqual(list(rows(5, 1), 'after-1'));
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

  // Rows behind the refresh that were read one by one: as they are now, or gone (null).
  it('takes over a row that was read alone, and keeps where to go on', () => {
    const now = { ...row(1), status: 'failed' };
    expect(settleRows(list(rows(3, 1), 'after-1'), new Map([['e-1', now]]), 'after-2')).toEqual(list([row(3), row(2), now], 'after-1'));
  });

  it('goes on from the fresh position once a row was taken out, and finds the rows in between', () => {
    const settled = settleRows(list(rows(5, 1), 'after-1'), new Map([['e-2', null]]), 'after-4');
    expect(settled).toEqual(list([...rows(5, 3), row(1)], 'after-4'));
    const between = { ...row(9), createdAt: new Date(Date.parse(row(3).createdAt) - 500).toISOString() };
    const again = { ...row(3), status: 'completed' };
    expect(appendExecutions(settled, 'after-4', list([again, between, row(1), row(0)], null)))
      .toEqual(list([row(5), row(4), again, between, row(1), row(0)], null));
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
