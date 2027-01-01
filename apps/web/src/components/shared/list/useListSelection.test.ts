import { act, renderHook } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { describe, expect, it } from 'vitest';
import type { RowFacts } from './types';
import { useListSelection, type UseListSelectionArgs } from './useListSelection';

interface Fruit {
  id: string;
  name: string;
  orgId: string;
  locked?: boolean;
}

const fruit = (n: number, extra: Partial<Fruit> = {}): Fruit => ({ id: `f${n}`, name: `Fruit ${n}`, orgId: 'org-a', ...extra });
const page1 = [fruit(1), fruit(2), fruit(3), fruit(4)];
const page2 = [fruit(5), fruit(6), fruit(7), fruit(8)];

const factsOf = (row: Fruit): RowFacts => ({
  class: 'agent',
  status: 'online',
  orgId: row.orgId,
  siteId: null,
  decommissioned: false,
});

type Query = { filter: string };

function setup(overrides: Partial<UseListSelectionArgs<Fruit>> = {}) {
  const initial: UseListSelectionArgs<Fruit> = {
    getRowId: (row) => row.id,
    getRowFacts: factsOf,
    isSelectable: (row) => (row.locked ? { reason: 'Locked fruit' } : true),
    resetKey: 'filter-a',
    ...overrides,
  };
  return renderHook((props: UseListSelectionArgs<Fruit>) => useListSelection<Fruit, Query>(props), {
    initialProps: initial,
  });
}

describe('useListSelection', () => {
  it('the header tick adds the page and untick removes only the page', () => {
    const { result } = setup();
    act(() => result.current.toggleRow(page2[0]!));
    act(() => result.current.togglePage(page1));
    expect(result.current.selectedCount).toBe(5);
    expect(result.current.pageState(page1)).toBe('all');
    act(() => result.current.togglePage(page1));
    expect(result.current.selectedCount).toBe(1);
    expect(result.current.isSelected('f5')).toBe(true);
  });

  it('a new filter clears the selection with the render that shows it: a tick on its rows is kept', () => {
    const args: UseListSelectionArgs<Fruit> = { getRowId: (row) => row.id, getRowFacts: factsOf, resetKey: 'filter-a' };
    const { result, rerender } = renderHook((props: UseListSelectionArgs<Fruit>) => {
      const selection = useListSelection<Fruit, Query>(props);
      // The first moment the new rows can be ticked.
      useLayoutEffect(() => {
        if (props.resetKey === 'filter-b') selection.toggleRow(page2[0]!);
      }, [props.resetKey]);
      return selection;
    }, { initialProps: args });
    act(() => result.current.toggleRow(page1[0]!));
    rerender({ ...args, resetKey: 'filter-b' });
    expect(result.current.isSelected('f1')).toBe(false);
    expect(result.current.isSelected('f5')).toBe(true);
  });

  it('is tri-state', () => {
    const { result } = setup();
    expect(result.current.pageState(page1)).toBe('none');
    act(() => result.current.toggleRow(page1[1]!));
    expect(result.current.pageState(page1)).toBe('some');
    act(() => result.current.togglePage(page1));
    expect(result.current.pageState(page1)).toBe('all');
  });

  it('ticks survive paging and sorting', () => {
    const { result } = setup();
    act(() => result.current.toggleRow(page1[0]!));
    act(() => result.current.toggleRow(page2[2]!));
    // A re-sorted page with the same rows in another order.
    const resorted = [...page1].reverse();
    expect(result.current.pageState(resorted)).toBe('some');
    expect(result.current.isSelected('f1')).toBe(true);
    expect(result.current.isSelected('f7')).toBe(true);
    expect(result.current.selectedCount).toBe(2);
  });

  it('switches to matching mode, and unticking there adds to excluded', () => {
    const { result } = setup();
    act(() => result.current.togglePage(page1));
    act(() => result.current.selectAllMatching({ filter: 'ripe' }, 3214));
    expect(result.current.selection).toMatchObject({ mode: 'matching', query: { filter: 'ripe' }, total: 3214 });
    expect(result.current.selectedCount).toBe(3214);
    expect(result.current.isSelected('f8')).toBe(true);
    act(() => result.current.toggleRow(page1[2]!));
    expect(result.current.isSelected('f3')).toBe(false);
    expect(result.current.selectedCount).toBe(3213);
    expect(result.current.pageState(page1)).toBe('some');
    expect(result.current.targets()).toEqual({ mode: 'matching', query: { filter: 'ripe' }, excluded: ['f3'] });
    act(() => result.current.toggleRow(page1[2]!));
    expect(result.current.selectedCount).toBe(3214);
  });

  it('the header untick in matching mode excludes the page, and the tick includes it again', () => {
    const { result } = setup();
    act(() => result.current.selectAllMatching({ filter: 'ripe' }, 100));
    act(() => result.current.togglePage(page1));
    expect(result.current.selectedCount).toBe(96);
    expect(result.current.pageState(page1)).toBe('none');
    act(() => result.current.togglePage(page1));
    expect(result.current.selectedCount).toBe(100);
  });

  it('a filter, search, scope or class change clears the selection and announces it', () => {
    const { result, rerender } = setup();
    act(() => result.current.togglePage(page1));
    expect(result.current.announcement).toBe('4 selected');
    rerender({
      getRowId: (row) => row.id,
      getRowFacts: factsOf,
      resetKey: 'filter-b',
    });
    expect(result.current.selectedCount).toBe(0);
    expect(result.current.announcement).toBe('Selection cleared because the filter changed');
  });

  it('a reset with nothing selected announces nothing', () => {
    const { result, rerender } = setup();
    rerender({ getRowId: (row) => row.id, resetKey: 'filter-b' });
    expect(result.current.announcement).toBe('');
  });

  it('announces the matching selection', () => {
    const { result } = setup();
    act(() => result.current.selectAllMatching({ filter: 'ripe' }, 3214));
    expect(result.current.announcement).toBe('All 3,214 matching selected');
  });

  it('shift-click selects a range on the current page only', () => {
    const { result } = setup();
    act(() => result.current.toggleRow(page1[0]!, { pageRows: page1 }));
    act(() => result.current.toggleRow(page1[3]!, { shiftKey: true, pageRows: page1 }));
    expect(['f1', 'f2', 'f3', 'f4'].every((id) => result.current.isSelected(id))).toBe(true);
    // The anchor is on page 1; a shift-click on page 2 is a plain toggle.
    act(() => result.current.toggleRow(page2[3]!, { shiftKey: true, pageRows: page2 }));
    expect(result.current.selectedCount).toBe(5);
    expect(result.current.isSelected('f5')).toBe(false);
  });

  it('a shift-click range applies the clicked row’s new state and skips rows that cannot be ticked', () => {
    const rows = [fruit(1), fruit(2, { locked: true }), fruit(3), fruit(4)];
    const { result } = setup();
    act(() => result.current.togglePage(rows));
    expect(result.current.isSelected('f2')).toBe(false);
    act(() => result.current.toggleRow(rows[0]!, { pageRows: rows }));
    act(() => result.current.toggleRow(rows[3]!, { shiftKey: true, pageRows: rows }));
    expect(result.current.selectedCount).toBe(0);
  });

  it('a row that is not selectable cannot be ticked and gives its reason', () => {
    const locked = fruit(9, { locked: true });
    const { result } = setup();
    act(() => result.current.toggleRow(locked));
    expect(result.current.isSelected('f9')).toBe(false);
    expect(result.current.selectableReason(locked)).toBe('Locked fruit');
    expect(result.current.selectableReason(page1[0]!)).toBeNull();
    expect(result.current.pageState([locked])).toBe('none');
  });

  it('captures row facts at tick time', () => {
    const { result } = setup();
    const row = fruit(1);
    act(() => result.current.toggleRow(row));
    // The row moves organization after it was ticked; the captured facts do not.
    row.orgId = 'org-b';
    const targets = result.current.targets();
    expect(targets).toEqual({ mode: 'ids', ids: ['f1'], facts: [expect.objectContaining({ orgId: 'org-a' })] });
    expect(result.current.tickedRows().get('f1')?.facts?.orgId).toBe('org-a');
  });

  it('clear empties the selection', () => {
    const { result } = setup();
    act(() => result.current.selectAllMatching({ filter: 'ripe' }, 10));
    act(() => result.current.clear());
    expect(result.current.selection.mode).toBe('ids');
    expect(result.current.selectedCount).toBe(0);
  });
});

describe('useListSelection: snapshot and restore (#15675)', () => {
  /** As the store of the browser gives it back. */
  const stored = (value: unknown): unknown => JSON.parse(JSON.stringify(value));
  const tickThree = () => {
    const { result } = setup();
    act(() => result.current.toggleRow(page2[1]!));
    act(() => result.current.toggleRow(page1[2]!));
    act(() => result.current.toggleRow(page1[0]!));
    return stored(result.current.snapshot());
  };

  it('restores rows of two pages in tick order, with their facts', () => {
    const snapshot = tickThree();
    const { result } = setup();
    let ok = false;
    act(() => { ok = result.current.restore(snapshot); });
    expect(ok).toBe(true);
    expect([...result.current.tickedRows().keys()]).toEqual(['f6', 'f3', 'f1']);
    expect(result.current.targets()).toEqual({ mode: 'ids', ids: ['f6', 'f3', 'f1'], facts: [factsOf(page2[1]!), factsOf(page1[2]!), factsOf(page1[0]!)] });
    expect(result.current.announcement).toBe('3 selected');
  });

  it('a row that is on the page now comes back as it is now', () => {
    const snapshot = tickThree();
    const { result } = setup();
    const moved = fruit(1, { orgId: 'org-b' });
    act(() => { result.current.restore(snapshot, { rows: [moved], total: 8 }); });
    expect(result.current.tickedRows().get('f1')).toEqual({ row: moved, facts: factsOf(moved) });
    expect(result.current.tickedRows().get('f6')!.facts).toEqual(factsOf(page2[1]!));
    expect([...result.current.tickedRows().keys()]).toEqual(['f6', 'f3', 'f1']);
  });

  it('restores "all matching" with its exclusions', () => {
    const first = setup();
    act(() => first.result.current.selectAllMatching({ filter: 'ripe' }, 10));
    act(() => first.result.current.toggleRow(page1[1]!));
    const { result } = setup();
    act(() => { result.current.restore(stored(first.result.current.snapshot())); });
    expect(result.current.targets()).toEqual({ mode: 'matching', query: { filter: 'ripe' }, excluded: ['f2'] });
    expect(result.current.selectedCount).toBe(9);
  });

  it('"all matching" counts what matches now', () => {
    const first = setup();
    act(() => first.result.current.selectAllMatching({ filter: 'ripe' }, 10));
    const { result } = setup();
    act(() => { result.current.restore(stored(first.result.current.snapshot()), { rows: page1, total: 13 }); });
    expect(result.current.selectedCount).toBe(13);
  });

  it('"all matching" without some rows does not come back when another number matches: the count would be a guess', () => {
    const first = setup();
    act(() => first.result.current.selectAllMatching({ filter: 'ripe' }, 10));
    act(() => first.result.current.toggleRow(page1[1]!));
    const snapshot = stored(first.result.current.snapshot());
    const { result } = setup();
    let ok = true;
    // Whether the row taken out is among those that went cannot be told.
    act(() => { ok = result.current.restore(snapshot, { rows: page1, total: 9 }); });
    expect(ok).toBe(false);
    expect(result.current.selectedCount).toBe(0);
    act(() => { ok = result.current.restore(snapshot, { rows: page1, total: 10 }); });
    expect(ok).toBe(true);
    expect(result.current.selectedCount).toBe(9);
  });

  it('restores nothing under another filter, search or organization', () => {
    const snapshot = tickThree();
    const { result } = setup({ resetKey: 'filter-b' });
    let ok = true;
    act(() => { ok = result.current.restore(snapshot); });
    expect(ok).toBe(false);
    expect(result.current.selectedCount).toBe(0);
    expect(result.current.announcement).toBe('');
  });

  it('a snapshot names the filter shown now, not the first one', () => {
    const args: UseListSelectionArgs<Fruit> = { getRowId: (row) => row.id, resetKey: 'filter-a' };
    const { result, rerender } = renderHook((props: UseListSelectionArgs<Fruit>) => useListSelection<Fruit, Query>(props), { initialProps: args });
    rerender({ ...args, resetKey: 'filter-b' });
    expect(result.current.snapshot()).toEqual({ v: 1, resetKey: 'filter-b', mode: 'ids', rows: [] });
  });

  const row = { row: page1[0], facts: factsOf(page1[0]!) };
  it.each([
    ['nothing', null],
    ['text', 'f1'],
    ['a list', [row]],
    ['another version', { v: 2, resetKey: 'filter-a', mode: 'ids', rows: [row] }],
    ['another mode', { v: 1, resetKey: 'filter-a', mode: 'none', rows: [row] }],
    ['no rows', { v: 1, resetKey: 'filter-a', mode: 'ids' }],
    ['one row it cannot name among good ones', { v: 1, resetKey: 'filter-a', mode: 'ids', rows: [row, { row: { name: 'x' }, facts: null }] }],
    ['a row that is none', { v: 1, resetKey: 'filter-a', mode: 'ids', rows: [{ row: null, facts: null }] }],
    ['facts that are none', { v: 1, resetKey: 'filter-a', mode: 'ids', rows: [{ row: page1[0], facts: { status: 1 } }] }],
    ['no query', { v: 1, resetKey: 'filter-a', mode: 'matching', excluded: [], total: 3 }],
    ['an exclusion that is no id', { v: 1, resetKey: 'filter-a', mode: 'matching', query: {}, excluded: [1], total: 3 }],
    ['a total that is no number', { v: 1, resetKey: 'filter-a', mode: 'matching', query: {}, excluded: [], total: null }],
  ])('ignores a stored value it does not know: %s', (_what, value) => {
    const { result } = setup();
    let ok = true;
    act(() => { ok = result.current.restore(value); });
    expect(ok).toBe(false);
    expect(result.current.selectedCount).toBe(0);
  });

  it('a change of filter after it clears the restored ticks', () => {
    const snapshot = tickThree();
    const args: UseListSelectionArgs<Fruit> = { getRowId: (r) => r.id, resetKey: 'filter-a' };
    const { result, rerender } = renderHook((props: UseListSelectionArgs<Fruit>) => useListSelection<Fruit, Query>(props), { initialProps: args });
    act(() => { result.current.restore(snapshot); });
    expect(result.current.selectedCount).toBe(3);
    rerender({ ...args, resetKey: 'filter-b' });
    expect(result.current.selectedCount).toBe(0);
  });
});

describe('useListSelection: untickRows (#14460)', () => {
  it('unticks only the rows given and drops a shift anchor among them', () => {
    const { result } = setup();
    act(() => result.current.toggleRow(page1[0]!));
    act(() => result.current.toggleRow(page1[1]!)); // anchor: f2
    act(() => result.current.untickRows([page1[1]!]));
    expect(result.current.selectedCount).toBe(1);
    expect(result.current.isSelected('f1')).toBe(true);
    // The anchor went with f2: a shift-click ticks only the row clicked.
    act(() => result.current.toggleRow(page1[3]!, { shiftKey: true, pageRows: page1 }));
    expect(result.current.selectedCount).toBe(2);
    expect(result.current.isSelected('f3')).toBe(false);
  });

  it('changes nothing when none of the rows is ticked', () => {
    const { result } = setup();
    act(() => result.current.toggleRow(page1[0]!));
    const before = result.current.selection;
    const announced = result.current.announcement;
    act(() => result.current.untickRows([page1[2]!, page1[3]!]));
    expect(result.current.selection).toBe(before);
    expect(result.current.announcement).toBe(announced);
  });

  it('leaves an "all matching" selection as it is', () => {
    const { result } = setup();
    act(() => result.current.selectAllMatching({ filter: 'x' }, 40));
    act(() => result.current.untickRows([page1[0]!]));
    expect(result.current.selectedCount).toBe(40);
    expect(result.current.isSelected('f1')).toBe(true);
  });
});

describe('settle', () => {
  it('unticks only the rows an action was carried out on, also those of another page', () => {
    const { result } = setup();
    act(() => result.current.togglePage(page1));
    act(() => result.current.toggleRow(page2[0]!));
    act(() => result.current.settle({ rowIds: ['f1', 'f5'] }));
    expect([...result.current.tickedRows().keys()]).toEqual(['f2', 'f3', 'f4']);
  });

  it('clears the "all matching" selection it ran on, or leaves in it what was refused', () => {
    const { result } = setup();
    const query = { filter: 'a' };
    act(() => result.current.selectAllMatching(query, 40));
    act(() => result.current.settle({ rowIds: ['f1', 'f2'], matching: { query, whole: false } }));
    expect(result.current.selectedCount).toBe(38);
    expect(result.current.isSelected('f1')).toBe(false);
    act(() => result.current.settle({ rowIds: ['f3'], matching: { query, whole: true } }));
    expect(result.current.selectedCount).toBe(0);
  });

  it('leaves an "all matching" selection made since as it is', () => {
    const { result } = setup();
    act(() => result.current.selectAllMatching({ filter: 'b' }, 40));
    act(() => result.current.settle({ rowIds: ['f1'], matching: { query: { filter: 'b' }, whole: true } }));
    act(() => result.current.settle({ rowIds: ['f1'] }));
    expect(result.current.selectedCount).toBe(40);
  });
});
