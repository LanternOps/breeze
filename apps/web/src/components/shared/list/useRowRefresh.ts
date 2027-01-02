import { useDeferredValue } from 'react';
import { getEffectiveTimeFormat } from '@/lib/dateTimeFormat';
import { resolvedFormattingLocale } from '@/lib/i18n/format';

/**
 * What a row draws from besides its own props: the minute, for relative times,
 * the formatting locale and the 12h/24h choice. Rows are memoized, so they take
 * this as a prop to be drawn again when it changes. A new minute is deferred: the
 * render that finds it draws only the rows that changed, and the others follow
 * without blocking.
 */
export function useRowRefresh(): string {
  const minute = useDeferredValue(Math.floor(Date.now() / 60_000));
  return `${resolvedFormattingLocale()}:${getEffectiveTimeFormat()}:${minute}`;
}
