import { useEffect, useState } from 'react';

const SEARCH_DEBOUNCE_MS = 300;
/** The longest search the server takes. */
export const SEARCH_MAX_LENGTH = 200;

/** The search text once typing pauses. Clearing the box takes effect at once. */
export function useDebouncedSearch(text: string): string {
  const trimmed = text.trim();
  const [settled, setSettled] = useState(trimmed);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(trimmed), trimmed ? SEARCH_DEBOUNCE_MS : 0);
    return () => clearTimeout(timer);
  }, [trimmed]);
  return trimmed ? settled : '';
}
