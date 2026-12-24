import { useRef } from 'react';
import { useRead, type Read } from '../shared/states';

export interface ListRead<T> extends Read<T> {
  /** `data` is what was shown before; the read of the present page or filter is on its way. */
  busy: boolean;
}

/**
 * A `useRead` for a filtered or paged list: until the answer for a new key
 * comes, what was shown stays, `busy`. Once a read fails nothing old is left,
 * for it is of another filter or page.
 */
export function useListRead<T>(key: string, load: (key: string, signal: AbortSignal) => Promise<T>): ListRead<T> {
  const read = useRead<T>(key, load);
  const last = useRef<T | null>(null);
  if (read.data !== null) last.current = read.data;
  else if (read.error) last.current = null;
  return { ...read, data: read.error ? null : last.current, busy: read.loading && last.current !== null };
}
