import { describe, expect, it } from 'vitest';
import { appendExecutions, mergeRefreshed, refreshLimit, type ExecutionList } from './drExecutionList';

const row = (n: number) => ({ id: `e-${n}` });
const rows = (from: number, to: number) => Array.from({ length: from - to + 1 }, (_, index) => row(from - index));
const list = (entries: { id: string }[], nextCursor: string | null): ExecutionList<{ id: string }> => ({
  rows: entries, hasMore: nextCursor !== null, nextCursor,
});

describe('the loaded execution list', () => {
  it('asks a refresh for all rows it holds, from 100 up to the most the API answers', () => {
    expect([0, 100, 150, 900].map(refreshLimit)).toEqual([100, 100, 150, 500]);
  });

  it('keeps the older rows, and where to go on, when a new execution moves the page', () => {
    expect(mergeRefreshed(list(rows(5, 1), 'after-1'), list(rows(6, 2), 'after-2'))).toEqual(list(rows(6, 1), 'after-1'));
  });

  it('takes the fresh page alone when the two do not meet, or when it holds everything', () => {
    expect(mergeRefreshed(list(rows(5, 1), 'after-1'), list(rows(20, 16), 'after-16'))).toEqual(list(rows(20, 16), 'after-16'));
    expect(mergeRefreshed(list(rows(5, 1), 'after-1'), list(rows(5, 3), null))).toEqual(list(rows(5, 3), null));
    expect(mergeRefreshed(null, list(rows(2, 1), null))).toEqual(list(rows(2, 1), null));
  });

  it('adds an older page only where it was asked for', () => {
    const held = list(rows(5, 3), 'after-3');
    expect(appendExecutions(held, 'after-3', list(rows(2, 1), null))).toEqual(list(rows(5, 1), null));
    expect(appendExecutions(held, 'after-9', list(rows(2, 1), null))).toBe(held);
  });
});
