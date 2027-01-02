import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * Rows with an action under way. One is held from `hold` until the read that
 * follows `letGo` has been answered: until then the row still shows its state
 * from before the action, and would offer the action again. Call `letGo`
 * together with the reload of the list; `loading` is of that list.
 */
export function useHeldUntilRead(loading: boolean) {
  const [held, setHeld] = useState<ReadonlySet<string>>(new Set());
  const done = useRef(new Set<string>());
  useEffect(() => {
    if (loading || done.current.size === 0) return;
    const over = done.current;
    done.current = new Set();
    setHeld((ids) => new Set([...ids].filter((id) => !over.has(id))));
  }, [loading]);
  return {
    held,
    hold: useCallback((id: string) => setHeld((ids) => new Set(ids).add(id)), []),
    letGo: useCallback((id: string) => { done.current.add(id); }, []),
    /** At once, for an action that changed nothing: no read follows it. */
    release: useCallback((id: string) => setHeld((ids) => new Set([...ids].filter((other) => other !== id))), []),
  };
}
