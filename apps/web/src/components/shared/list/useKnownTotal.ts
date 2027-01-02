import { useRef } from 'react';

/**
 * The last total of one list, so that its pager can stay while a page is read
 * and after that failed. `key` names the list (its filters, not its page):
 * the total of another list is never given. `total` is null while not known.
 */
export function useKnownTotal(key: string, total: number | null): number | null {
  const known = useRef<{ key: string; total: number } | null>(null);
  if (total !== null) known.current = { key, total };
  return known.current?.key === key ? known.current.total : null;
}
