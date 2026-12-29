import { useCallback, useMemo, useState } from 'react';
import type { Patch } from './PatchList';
import { listedStatus } from './patchListFilterQuery';
import type { PatchDecision, TickedPatch } from './usePatchCatalog';

type Selection = ReadonlyMap<string, TickedPatch>;
const NONE: Selection = new Map();
const byId = (patches: Iterable<TickedPatch>): Selection => new Map([...patches].map((patch) => [patch.id, patch]));

/**
 * The ticked patches of the list, over all its pages. The page holds only the
 * rows of one page, so each ticked patch is kept with the status it had when it
 * was ticked. What was decided since is not taken over here: the check before a
 * bulk action compares with it, and says which ticks are gone (`PatchList`).
 * Only a decision made in this page (`decision`) ends a tick at once.
 */
export function usePatchSelection(rows: readonly Patch[], decision: PatchDecision | null) {
  const [selected, setSelected] = useState<Selection>(NONE);

  const [seen, setSeen] = useState(decision);
  if (seen !== decision) {
    setSeen(decision);
    if (decision !== null && selected.size > 0) {
      const { ids, change } = decision;
      setSelected(byId([...selected.values()].filter((patch) => !ids.has(patch.id) || listedStatus({ ...patch, ...change }) === listedStatus(patch))));
    }
  }

  const allPageSelected = rows.length > 0 && rows.every((row) => selected.has(row.id));
  const somePageSelected = rows.some((row) => selected.has(row.id));

  const replace = useCallback((patches: Iterable<TickedPatch>) => setSelected(byId(patches)), []);
  const toggleSelect = useCallback((patch: TickedPatch) => {
    setSelected((prev) => {
      const next = new Map(prev);
      if (!next.delete(patch.id)) next.set(patch.id, patch);
      return next;
    });
  }, []);
  const togglePage = () => {
    setSelected((prev) => {
      const next = new Map(prev);
      for (const row of rows) {
        if (allPageSelected) next.delete(row.id);
        else if (!next.has(row.id)) next.set(row.id, row);
      }
      return next;
    });
  };
  const clearSelection = useCallback(() => setSelected(NONE), []);

  return {
    selected,
    selectedPatches: useMemo(() => [...selected.values()], [selected]),
    allPageSelected,
    somePageSelected,
    replace,
    toggleSelect,
    togglePage,
    clearSelection,
  };
}
