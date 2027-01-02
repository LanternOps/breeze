import { useRef, useState } from 'react';

/**
 * Rows of a `useRead` list that an action of this page took away. They leave the
 * screen at once, not when the list was read again, which may be late or fail.
 * Reload after `takeOut`: that read drops an older one, so the next answer
 * knows about the action and decides alone.
 */
export function useTakenOut(read: { loadedAt: Date | null }) {
  // The answer on screen now, also for an action that began under an older one.
  const shown = useRef(read.loadedAt);
  shown.current = read.loadedAt;
  const [taken, setTaken] = useState<{ since: Date | null; ids: string[] }>({ since: null, ids: [] });

  return {
    takeOut: (id: string) => setTaken((prev) => {
      const since = shown.current;
      return { since, ids: prev.since === since ? [...prev.ids, id] : [id] };
    }),
    isTakenOut: (id: string) => taken.since === read.loadedAt && taken.ids.includes(id),
  };
}
