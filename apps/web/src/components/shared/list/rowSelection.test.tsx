import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import '@/lib/i18n';
import { listRowSelection, type TickLimit } from './rowSelection';
import { useListSelection } from './useListSelection';

interface Row { id: string }
const row = (n: number): Row => ({ id: `r${n}` });
const ROWS = [1, 2, 3, 4, 5].map(row);
const getRowId = (r: Row) => r.id;

function setup(limit?: TickLimit<Row>, rows: readonly Row[] = ROWS) {
  const { result } = renderHook(() => {
    const api = useListSelection<Row>({ getRowId, resetKey: 'x' });
    return { api, ticks: listRowSelection(api, { rows, getRowId, rowLabel: getRowId, limit }) };
  });
  return {
    ticks: () => result.current.ticks,
    api: () => result.current.api,
    ticked: () => ROWS.filter((r) => result.current.ticks.isSelected(r.id)).map((r) => r.id),
    tick: (n: number, shift = false) => act(() => result.current.ticks.onToggleRow(row(n), shift)),
    all: () => act(() => result.current.ticks.onTogglePage()),
  };
}

describe('listRowSelection', () => {
  it('without a limit ticks a range and all rows, and clears', () => {
    const s = setup();
    s.tick(2);
    s.tick(4, true);
    expect(s.ticked()).toEqual(['r2', 'r3', 'r4']);
    expect(s.ticks().pageState).toBe('some');
    s.all();
    expect(s.ticks().pageState).toBe('all');
    s.all();
    expect(s.ticked()).toEqual([]);
  });

  it('with a limit keeps the earlier ticks and adds from the top until it is reached', () => {
    const s = setup({ max: 3, reason: 'At most 3' });
    s.tick(5);
    s.all();
    expect(s.ticked()).toEqual(['r1', 'r2', 'r5']);
    expect(s.ticks().selectableReason(row(3))).toBe('At most 3');
    expect(s.ticks().selectableReason(row(1))).toBeNull();
    s.all();
    expect(s.ticked()).toEqual([]);
  });

  it('cuts a range at the limit', () => {
    const s = setup({ max: 2, reason: 'At most 2' });
    s.tick(5);
    s.tick(2, true);
    expect(s.ticked()).toEqual(['r2', 'r5']);
  });

  it('counts ticks outside the rows drawn here', () => {
    const s = setup({ max: 3, reason: 'At most 3', of: ROWS }, ROWS.slice(0, 3));
    act(() => s.api().togglePage(ROWS.slice(3)));
    s.all();
    expect(s.ticked()).toEqual(['r1', 'r4', 'r5']);
  });
});
