import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react';
import { AppState } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';

import { reportInternalError } from '../../lib/errorReporting';

import { createFreshRecord, type FreshRecord, type FreshRecordSnapshot } from './freshRecord';

/**
 * Reads a detail page's record when the page gets the focus and when the app
 * comes back to the foreground. `read` is taken once, so pass a module function.
 */
export function useFreshRecord<T>(
  id: string,
  read: (id: string) => Promise<T>,
  area: string
): FreshRecordSnapshot<T> & Pick<FreshRecord<T>, 'refresh' | 'amend'> {
  const ref = useRef<FreshRecord<T> | null>(null);
  if (!ref.current) ref.current = createFreshRecord(read);
  const fresh = ref.current;
  const snapshot = useSyncExternalStore(fresh.subscribe, fresh.getSnapshot, fresh.getSnapshot);

  useFocusEffect(
    useCallback(() => {
      fresh.open(id);
      void fresh.refresh();
      const subscription = AppState.addEventListener('change', (next) => {
        if (next === 'active') void fresh.refresh();
      });
      return () => subscription.remove();
    }, [fresh, id])
  );

  // The raw reason is internal (issue #3141): it is reported, never shown.
  const { failure } = snapshot;
  useEffect(() => {
    if (failure) reportInternalError(failure, area);
  }, [failure, area]);

  // A reused screen renders once with the new id before the effect above runs;
  // the record of the page before must not show in that frame.
  const current: FreshRecordSnapshot<T> =
    snapshot.id === id ? snapshot : { id, record: null, reading: Boolean(id), failure: null };
  return { ...current, refresh: fresh.refresh, amend: fresh.amend };
}
