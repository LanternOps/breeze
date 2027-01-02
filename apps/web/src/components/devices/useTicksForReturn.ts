import { useMemo, useRef } from 'react';
import { dropListSelection, flowPrefillKeyOf, readListSelection } from '@/lib/flowPrefill';
import { DEVICES_LIST_PATH, storableSelection, withReturnKey } from '@/lib/listReturn';
import { replaceUrl } from '@/lib/replaceUrl';
import { useAuthStore } from '@/stores/auth';
import type { DeviceListViewProps } from './list/DeviceListView';

type SelectionStore = NonNullable<DeviceListViewProps['selectionStore']>;

const DEVICES_LIST_PATHS: readonly string[] = [DEVICES_LIST_PATH];

/** The address of the list on the page with one of these paths. */
const addressOf = (paths: readonly string[]) => {
  /** Back shows the address of the next page while this one is still on screen: that one is never read or written. */
  const onOwnPage = () => paths.includes(window.location.pathname.replace(/\/$/, ''));
  return {
    onOwnPage,
    /** The key in the address of the list; null when there is none, or when the address is another page's. */
    keyInAddress: () => (onOwnPage() ? flowPrefillKeyOf(window.location.hash) : null),
    /** Puts the key into the address of the list, or takes it out. */
    writeKey: (key: string | null): void => {
      if (!onOwnPage()) return;
      const now = `${window.location.pathname}${window.location.search}${window.location.hash}`;
      const next = withReturnKey(now, key);
      if (next !== now) replaceUrl(next);
    },
  };
};

/**
 * The ticks of a list of devices (the Devices page's, unless `paths` names another page) over a visit to the flow editor (#15675): **Schedule…**
 * leaves them in the entry of its choice and the entry's key in the address of
 * the list; the list reads them there when it is opened again.
 *
 * - They come back once. The address keeps the key only as long as the ticks on
 *   screen are those of the entry, so a reload never ticks what the person has
 *   unticked since. The entry loses them as well then, because the editor's link
 *   back names it too; the choice and the draft stay.
 * - Ticks that wait for their filter are over once the address has another key
 *   or none, or another person has signed in.
 * - An entry that is gone (saved, too old, another person's) gives no ticks and
 *   its key leaves the address.
 *
 * `paths`: where the list stands; a constant of the module, not a new array on each render.
 */
export function useTicksForReturn(enabled: boolean, paths: readonly string[] = DEVICES_LIST_PATHS): {
  store: SelectionStore | undefined;
  leaving: { selection: () => unknown; keepKey: (key: string) => void } | undefined;
} {
  const userId = useAuthStore((s) => s.user?.id);
  const { onOwnPage, keyInAddress, writeKey } = useMemo(() => addressOf(paths), [paths]);
  const ref: SelectionStore['ref'] = useRef(null);
  /** A refresh reads in place; the list mounts again only after a read that left nothing. What came back once, or was changed, does not come back then. */
  const done = useRef(false);
  /** Whose ticks the list has or waits to have: the entry they are in, and its person. */
  const source = useRef<{ key: string; userId: string } | null>(null);

  // Not before it is known who asks: an entry is read for its maker only.
  const store = useMemo<SelectionStore | undefined>(() => {
    if (!enabled || !userId) return undefined;
    /** The ticks of the address's entry; a key that leads to none leaves the address. */
    const stored = () => {
      const key = keyInAddress();
      const ticks = key && readListSelection(key, userId);
      if (key && ticks === null) writeKey(null);
      return key && ticks !== null ? { key, ticks } : null;
    };
    const over = () => {
      done.current = true;
      // The address of the next page is there before this list goes: its filter is no change by the person.
      if (!onOwnPage()) return;
      const key = source.current?.userId === userId ? source.current.key : keyInAddress();
      if (key) dropListSelection(key, userId);
      source.current = null;
      writeKey(null);
    };
    return {
      ref,
      read: () => {
        if (done.current) {
          // Mounted again after a read that left nothing.
          if (keyInAddress()) over();
          return null;
        }
        const found = stored();
        source.current = found && { key: found.key, userId };
        return found?.ticks ?? null;
      },
      stillStored: () => {
        const found = stored();
        return found !== null && found.key === source.current?.key && source.current.userId === userId;
      },
      onRestored: () => { done.current = true; },
      onChanged: over,
    };
  }, [enabled, userId, onOwnPage, keyInAddress, writeKey]);

  const leaving = useMemo(() => {
    if (!enabled || !userId) return undefined;
    return {
      selection: () => storableSelection(ref.current?.()),
      keepKey: (key: string) => {
        // For the next visit: should this page stay after all, a refresh ticks nothing.
        done.current = true;
        // Without the ticks when there were none, or when the browser had no room for them.
        const kept = readListSelection(key, userId) !== null;
        source.current = kept ? { key, userId } : null;
        writeKey(kept ? key : null);
      },
    };
  }, [enabled, userId, writeKey]);

  return { store, leaving };
}
