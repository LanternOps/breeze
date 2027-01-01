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
  const [kept, setKept] = useState<{ view: string; ids: ReadonlySet<string> }>({ view: "", ids: new Set() });
  // What the list was last asked for.
  const view = useRef("");
  const keep = useCallback((id: string) => {
    const on = view.current;
    setKept((prev) => ({ view: on, ids: new Set(prev.view === on ? [...prev.ids, id] : [id]) }));
  }, []);
  const keeps = useCallback((id: string, { filter, search }: ListQueryState) => {
    view.current = JSON.stringify([filter, search]);
    return kept.view === view.current && kept.ids.has(id);
  }, [kept]);
  return { keep, keeps };
}
