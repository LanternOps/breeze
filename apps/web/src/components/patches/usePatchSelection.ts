import { useCallback, useMemo, useState } from 'react';
import type { Patch } from './PatchList';
import { decidedPatch, type PatchDecision } from './usePatchCatalog';

type Selection = ReadonlyMap<string, Patch>;
const NONE: Selection = new Map();

/**
 * The ticked patches of the list, over all its pages. The page holds only the
 * rows of one page, so each ticked patch is kept as it was last seen: a question
 * about it still knows its title and its status. It is renewed when its row is
 * read again, and by a decision made here (`decision`) also when it is on
 * another page. One that no longer fits the filter (`belongs`) is ticked no
 * more, also when it comes back.
 */
export function usePatchSelection(rows: readonly Patch[], decision: PatchDecision | null, belongs: (patch: Patch) => boolean) {
  const [selected, setSelected] = useState<Selection>(NONE);

  const [seen, setSeen] = useState({ rows, decision });
  if (seen.rows !== rows || seen.decision !== decision) {
    setSeen({ rows, decision });
    if (selected.size > 0) {
      const fresh = new Map(rows.map((row) => [row.id, row]));
      const decided = seen.decision !== decision && decision !== null ? decision : null;
      setSelected(new Map(
        [...selected.values()]
          .map((patch) => fresh.get(patch.id) ?? (decided ? decidedPatch(patch, decided) : patch))
          .filter(belongs)
          .map((patch) => [patch.id, patch]),
      ));
    }
  }

  const allPageSelected = rows.length > 0 && rows.every((row) => selected.has(row.id));
  const somePageSelected = rows.some((row) => selected.has(row.id));

  const add = useCallback((patches: readonly Patch[]) => {
    // Read before a decision, one of them may not fit the filter any more.
    setSelected((prev) => new Map([...prev, ...patches.filter(belongs).map((patch) => [patch.id, patch] as const)]));
  }, [belongs]);
  const toggleSelect = useCallback((patch: Patch) => {
    setSelected((prev) => {
      const next = new Map(prev);
      if (!next.delete(patch.id)) next.set(patch.id, patch);
      return next;
    });
  }, []);
  const togglePage = () => {
    if (!allPageSelected) return add(rows);
    setSelected((prev) => {
      const next = new Map(prev);
      for (const row of rows) next.delete(row.id);
      return next;
    });
  };
  const clearSelection = useCallback(() => setSelected(NONE), []);

  return {
    selected,
    selectedPatches: useMemo(() => [...selected.values()], [selected]),
    allPageSelected,
    somePageSelected,
    add,
    toggleSelect,
    togglePage,
    clearSelection,
  };
}
