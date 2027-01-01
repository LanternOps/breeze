import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../lib/listPreferences', () => ({
  saveListPreferences: vi.fn((_listId: string, prefs: unknown) => Promise.resolve(prefs)),
}));

import { useAuthStore, type User } from '../../../stores/auth';
import type { ColumnChooserItem } from './ColumnChooser';
import { listPreferencesStorageKey, useListPreferences } from './useListPreferences';
import { chooserItemsForVisit, useVisitColumns } from './visitColumns';

const COLUMNS = [
  { id: 'name', label: 'Name', locked: true },
  { id: 'os', label: 'OS' },
  { id: 'site', label: 'Site' },
  { id: 'firewall', label: 'Firewall', chooserGroup: { id: 'security', label: 'Security' } },
  { id: 'encryption', label: 'Encryption', chooserGroup: { id: 'security', label: 'Security' } },
];
const DEFAULTS = ['name', 'os'];
const KEY = listPreferencesStorageKey('u1', 'devices');

function setup(visitColumns: readonly string[] | undefined) {
  return renderHook(
    (props: { visitColumns: readonly string[] | undefined }) => {
      const prefs = useListPreferences({
        listId: 'devices',
        columnIds: COLUMNS.map((c) => c.id),
        defaultColumns: DEFAULTS,
        lockedColumns: ['name'],
      });
      return { prefs, visit: useVisitColumns({ visitColumns: props.visitColumns, columns: COLUMNS, prefs }) };
    },
    { initialProps: { visitColumns } },
  );
}

/** The columns shown, in order. */
const shown = (visit: { order: readonly string[]; visibleIds: ReadonlySet<string> }) =>
  visit.order.filter((id) => visit.visibleIds.has(id));
const savedVisible = () => {
  const raw = localStorage.getItem(KEY);
  if (raw === null) return null;
  return (JSON.parse(raw) as { columns: Array<{ id: string; visible: boolean }> }).columns.filter((c) => c.visible).map((c) => c.id);
};
const save = (visible: string[]) =>
  localStorage.setItem(KEY, JSON.stringify({
    v: 1,
    columns: [...visible, ...COLUMNS.map((c) => c.id).filter((id) => !visible.includes(id))].map((id) => ({ id, visible: visible.includes(id) })),
    pageSize: 50,
  }));

beforeEach(() => {
  localStorage.clear();
  useAuthStore.setState({ user: { id: 'u1' } as unknown as User });
});

describe('columns for one visit', () => {
  it("adds the visit's columns after the saved ones", () => {
    save(['site', 'name']);
    const { result } = setup(['encryption', 'firewall']);
    expect(shown(result.current.visit)).toEqual(['site', 'name', 'encryption', 'firewall']);
    expect(savedVisible()).toEqual(['site', 'name']);
  });

  it('unticking one hides it for this visit only', () => {
    const { result, unmount } = setup(['firewall', 'encryption']);
    act(() => result.current.visit.toggleColumn('firewall'));
    expect(shown(result.current.visit)).toEqual(['name', 'os', 'encryption']);
    act(() => result.current.visit.toggleColumn('firewall'));
    expect(shown(result.current.visit)).toEqual(['name', 'os', 'firewall', 'encryption']);
    act(() => result.current.visit.toggleColumn('firewall'));
    expect(savedVisible()).toBeNull();
    unmount();
    expect(shown(setup(['firewall', 'encryption']).result.current.visit)).toEqual(['name', 'os', 'firewall', 'encryption']);
  });

  it('it has no move buttons', () => {
    const { result } = setup(['firewall']);
    const items: ColumnChooserItem[] = COLUMNS.map(({ id, label }) => ({ id, label }));
    const fixed = chooserItemsForVisit(items, COLUMNS, result.current.visit.addedIds).filter((i) => i.fixedPlace);
    expect(fixed.map((i) => i.id)).toEqual(['firewall']);
  });

  it('ticking another column saves that one alone', () => {
    const { result } = setup(['firewall']);
    act(() => result.current.visit.toggleColumn('site'));
    expect(savedVisible()).toEqual(['name', 'os', 'site']);
    expect(shown(result.current.visit)).toEqual(['name', 'os', 'site', 'firewall']);
  });

  it('an unknown id is ignored, and one named twice stands once', () => {
    const { result } = setup(['ghost', 'firewall', 'firewall']);
    expect(shown(result.current.visit)).toEqual(['name', 'os', 'firewall']);
    expect(result.current.visit.order).toHaveLength(COLUMNS.length);
  });

  it("a column the person already shows stays theirs: its place, its move buttons, and a tick on it is saved", () => {
    save(['firewall', 'name', 'os']);
    const { result } = setup(['firewall', 'encryption']);
    expect(shown(result.current.visit)).toEqual(['firewall', 'name', 'os', 'encryption']);
    expect([...result.current.visit.addedIds]).toEqual(['encryption']);
    act(() => result.current.visit.toggleColumn('firewall'));
    // Hidden, not brought back by the visit that names it too.
    expect(shown(result.current.visit)).toEqual(['name', 'os', 'encryption']);
    expect(savedVisible()).toEqual(['name', 'os']);
    act(() => result.current.visit.toggleColumn('firewall'));
    expect(shown(result.current.visit)).toEqual(['firewall', 'name', 'os', 'encryption']);
    expect(savedVisible()).toEqual(['firewall', 'name', 'os']);
  });

  it('a locked column is never one of the visit', () => {
    const { result } = setup(['name']);
    expect(result.current.visit.addedIds.size).toBe(0);
    expect(shown(result.current.visit)).toEqual(['name', 'os']);
  });

  it('Reset goes back to the default columns, without those of the visit', () => {
    save(['name', 'site']);
    const { result } = setup(['firewall', 'encryption']);
    act(() => result.current.visit.resetColumns());
    expect(shown(result.current.visit)).toEqual(['name', 'os']);
    act(() => result.current.visit.toggleColumn('firewall'));
    expect(shown(result.current.visit)).toEqual(['name', 'os', 'firewall']);
    expect(savedVisible()).toEqual(['name', 'os']);
  });

  it('a column that the address drops and names again is shown again; the other choices stay', () => {
    const { result, rerender } = setup(['firewall', 'encryption']);
    act(() => result.current.visit.toggleColumn('firewall'));
    act(() => result.current.visit.toggleColumn('encryption'));
    rerender({ visitColumns: ['encryption'] });
    expect(shown(result.current.visit)).toEqual(['name', 'os']);
    rerender({ visitColumns: ['encryption', 'firewall'] });
    expect(shown(result.current.visit)).toEqual(['name', 'os', 'firewall']);
  });

  it('without columns of the visit, order, visibility and ticks are those of the preferences', () => {
    save(['site', 'name']);
    const { result } = setup(undefined);
    expect(result.current.visit.order).toEqual(result.current.prefs.preferences.columns.map((c) => c.id));
    expect([...result.current.visit.visibleIds]).toEqual(result.current.prefs.visibleColumnIds);
    act(() => result.current.visit.toggleColumn('firewall'));
    expect(savedVisible()).toEqual(['site', 'name', 'firewall']);
  });
});

describe('chooserItemsForVisit', () => {
  it('gives an item its column\'s group, and leaves one without a group as it is', () => {
    const items: ColumnChooserItem[] = [{ id: 'os', label: 'OS' }, { id: 'firewall', label: 'Firewall', unavailableReason: 'No' }];
    const out = chooserItemsForVisit(items, COLUMNS, new Set());
    expect(out).toEqual([
      { id: 'os', label: 'OS' },
      { id: 'firewall', label: 'Firewall', unavailableReason: 'No', group: { id: 'security', label: 'Security' } },
    ]);
  });
});
