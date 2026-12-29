import { useMemo, useRef } from 'react';
import { flowPrefillKeyOf, readListSelection } from '@/lib/flowPrefill';
import { DEVICES_LIST_PATH, storableSelection, withReturnKey } from '@/lib/listReturn';
import { replaceUrl } from '@/lib/replaceUrl';
import { useAuthStore } from '@/stores/auth';
import type { DeviceListViewProps } from './list/DeviceListView';

type SelectionStore = NonNullable<DeviceListViewProps['selectionStore']>;

/** Back shows the address of the next page while this one is still on screen: that one is never read or written. */
const onOwnPage = () => window.location.pathname.replace(/\/$/, '') === DEVICES_LIST_PATH;

/** Puts the key into the address of the list, or takes it out. */
function writeKey(key: string | null): void {
  if (!onOwnPage()) return;
  const now = `${window.location.pathname}${window.location.search}${window.location.hash}`;
  const next = withReturnKey(now, key);
  if (next !== now) replaceUrl(next);
}

/**
 * The Devices page's ticks over a visit to the flow editor (#15675): **Schedule…**
 * leaves them in the entry of its choice and the entry's key in the address of
 * the list; the list reads them there when it is opened again.
 *
 * - They come back once. The address keeps the key only as long as the ticks on
 *   screen are those of the entry, so a reload never ticks what the person has
 *   unticked since.
 * - An entry that is gone (saved, too old, another person's) gives no ticks and
 *   its key leaves the address.
 */
export function useTicksForReturn(enabled: boolean): {
  store: SelectionStore | undefined;
  leaving: { selection: () => unknown; keepKey: (key: string) => void } | undefined;
} {
  const userId = useAuthStore((s) => s.user?.id);
  const ref: SelectionStore['ref'] = useRef(null);
  /** The list mounts again on each refresh: what came back once, or was changed, does not come back then. */
  const done = useRef(false);

  // Not before it is known who asks: an entry is read for its maker only.
  const store = useMemo<SelectionStore | undefined>(() => (enabled && userId ? {
    ref,
    read: () => {
      const key = onOwnPage() ? flowPrefillKeyOf(window.location.hash) : null;
      if (!key) return null;
      const stored = done.current ? null : readListSelection(key, userId);
      if (stored === null) writeKey(null);
      return stored;
    },
    onRestored: () => { done.current = true; },
    onChanged: () => {
      done.current = true;
      writeKey(null);
    },
  } : undefined), [enabled, userId]);

  const leaving = useMemo(() => {
    if (!enabled || !userId) return undefined;
    let given = false;
    return {
      selection: () => {
        // Not an earlier press's, should this one fail.
        given = false;
        const selection = storableSelection(ref.current?.(), userId);
        given = selection !== undefined;
        return selection;
      },
      keepKey: (key: string) => {
        // For the next visit: should this page stay after all, a refresh ticks nothing.
        done.current = true;
        writeKey(given ? key : null);
      },
    };
  }, [enabled, userId]);

  return { store, leaving };
}
