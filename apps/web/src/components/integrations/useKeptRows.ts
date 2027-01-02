import { useCallback, useRef, useState } from "react";
import type { ListQueryState } from "../shared/list";

/**
 * Rows that were acted on stay in the list until its filter or search changes.
 * A mapping decided under "still needs a decision" no longer matches it, and
 * would take its result with it.
 */
export function useKeptRows(): {
  keep(id: string): void;
  keeps(id: string, state: ListQueryState): boolean;
} {
  // Another filter or search forgets them, also for the way back to this one.
  const kept = useRef<{ view: string; ids: Set<string> }>({ view: "", ids: new Set() });
  const [count, setCount] = useState(0);
  const keep = useCallback((id: string) => {
    kept.current.ids.add(id);
    setCount((before) => before + 1);
  }, []);
  const keeps = useCallback((id: string, { filter, search }: ListQueryState) => {
    const view = JSON.stringify([filter, search]);
    if (kept.current.view !== view) kept.current = { view, ids: new Set() };
    return kept.current.ids.has(id);
    // A new function for each kept row: the list matches its rows again.
  }, [count]);
  return { keep, keeps };
}
