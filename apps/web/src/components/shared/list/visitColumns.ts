import { useEffect, useMemo, useState } from 'react';
import type { ColumnChooserItem } from './ColumnChooser';
import type { ListColumn } from './types';
import type { ListPreferencesApi } from './useListPreferences';

/**
 * Columns a page switches on for one visit (`ObjectList`'s `visitColumns`,
 * #15690), laid over what the person saved: they stand after the saved ones,
 * have a fixed place, and no choice about them reaches the preferences.
 */

type VisitColumn = Pick<ListColumn<never>, 'id' | 'locked' | 'chooserGroup'>;

/**
 * Why a column the visit names is not shown now: unticked for this visit
 * (`visit`), or it was the person's own saved column and they hid it (`saved`),
 * so ticking it again is a saved choice too.
 */
type HiddenColumns = ReadonlyMap<string, 'visit' | 'saved'>;

export interface VisitLayout {
  /** Every column of the preferences, those the visit adds last. */
  order: readonly string[];
  visibleIds: ReadonlySet<string>;
  /** The columns shown only because the visit names them. */
  addedIds: ReadonlySet<string>;
}

const NOTHING_HIDDEN: HiddenColumns = new Map();

/** Lays the visit's columns over the saved ones. A column the list does not know, or that is shown anyway, adds nothing. */
export function layVisitColumns(args: {
  visitColumns: readonly string[];
  hidden: HiddenColumns;
  columns: readonly VisitColumn[];
  savedOrder: readonly string[];
  savedVisibleIds: readonly string[];
}): VisitLayout {
  const { visitColumns, hidden, columns, savedOrder, savedVisibleIds } = args;
  const visible = new Set(savedVisibleIds);
  const canAdd = new Set(columns.filter((c) => !c.locked && !visible.has(c.id)).map((c) => c.id));
  const addedIds = new Set(visitColumns.filter((id) => canAdd.has(id) && !hidden.has(id)));
  if (addedIds.size === 0) return { order: savedOrder, visibleIds: visible, addedIds };
  return {
    order: [...savedOrder.filter((id) => !addedIds.has(id)), ...addedIds],
    visibleIds: new Set([...visible, ...addedIds]),
    addedIds,
  };
}

export interface VisitColumnsApi extends VisitLayout {
  toggleColumn(id: string): void;
  /** The default columns alone: those of the visit are hidden too, until ticked again. */
  resetColumns(): void;
}

export function useVisitColumns({ visitColumns, columns, prefs }: {
  visitColumns: readonly string[] | undefined;
  columns: readonly VisitColumn[];
  prefs: Pick<ListPreferencesApi, 'preferences' | 'visibleColumnIds' | 'toggleColumn' | 'resetColumns'>;
}): VisitColumnsApi {
  const [hidden, setHidden] = useState<HiddenColumns>(NOTHING_HIDDEN);
  // By content: a page may pass a new array on every render.
  const visitKey = (visitColumns ?? []).join('\u0000');
  const named = useMemo(() => (visitKey === '' ? [] : visitKey.split('\u0000')), [visitKey]);

  // A column the page stops naming is forgotten, so naming it again shows it.
  useEffect(() => {
    setHidden((prev) => {
      const kept = [...prev].filter(([id]) => named.includes(id));
      return kept.length === prev.size ? prev : new Map(kept);
    });
  }, [named]);

  const { preferences, visibleColumnIds } = prefs;
  const layout = useMemo(
    () => layVisitColumns({
      visitColumns: named,
      hidden,
      columns,
      savedOrder: preferences.columns.map((c) => c.id),
      savedVisibleIds: visibleColumnIds,
    }),
    [named, hidden, columns, preferences, visibleColumnIds],
  );

  const hide = (id: string, why: 'visit' | 'saved') => setHidden((prev) => new Map(prev).set(id, why));
  const toggleColumn = (id: string) => {
    if (!named.includes(id)) {
      prefs.toggleColumn(id);
      return;
    }
    if (layout.addedIds.has(id)) {
      hide(id, 'visit');
      return;
    }
    if (layout.visibleIds.has(id)) {
      // The person's own column: hiding it is saved, and the visit does not bring it back.
      hide(id, 'saved');
      prefs.toggleColumn(id);
      return;
    }
    if (hidden.get(id) === 'saved') prefs.toggleColumn(id);
    setHidden((prev) => new Map([...prev].filter(([other]) => other !== id)));
  };
  const resetColumns = () => {
    prefs.resetColumns();
    if (named.length > 0) setHidden(new Map(named.map((id) => [id, 'visit'])));
  };

  return { ...layout, toggleColumn, resetColumns };
}

/** The chooser's items with their group, and a fixed place for the columns the visit adds. */
export function chooserItemsForVisit(
  items: readonly ColumnChooserItem[],
  columns: readonly VisitColumn[],
  addedIds: ReadonlySet<string>,
): ColumnChooserItem[] {
  const groups = new Map(columns.map((c) => [c.id, c.chooserGroup]));
  return items.map((item) => {
    const group = groups.get(item.id);
    return { ...item, ...(group ? { group } : {}), ...(addedIds.has(item.id) ? { fixedPlace: true } : {}) };
  });
}
