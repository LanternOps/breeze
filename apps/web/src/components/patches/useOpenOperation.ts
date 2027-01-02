import { useCallback, useEffect, useRef, useState } from 'react';
import { useRead } from '../shared/states';
import { readOperation } from './patchHistoryRead';
import type { PatchHistoryEntry } from './patchHistory';

export interface OpenOperation {
  /** What is known of it; null when nothing is. */
  entry: PatchHistoryEntry | null;
  /** The list has it, or it was just read beside the list. False: `entry` is what was seen last, or there is none. */
  current: boolean;
  /** It is being read beside the list. */
  reading: boolean;
  readAgain(): void;
  /** Keeps a row that was pressed until the list or a read gives it. */
  keep(entry: PatchHistoryEntry): void;
}

/**
 * The open operation. The list gives it while it has it. When it left the page
 * or the filter (a pending one that ended), it is read beside the list, again
 * with each new answer of the list. `rows` is null while the list has nothing to show.
 */
export function useOpenOperation(deviceId: string, id: string | null, rows: PatchHistoryEntry[] | null): OpenOperation {
  const [kept, setKept] = useState<{ deviceId: string; entry: PatchHistoryEntry } | null>(null);
  const listed = rows?.find((entry) => entry.id === id) ?? null;
  const read = useRead(
    id !== null && rows !== null && listed === null ? JSON.stringify([deviceId, id]) : null,
    async (_key, signal) => ({ entry: await readOperation(deviceId, id!, signal) }),
    { keepOnFailure: () => true },
  );
  const { reload, data, error } = read;

  // The read above starts by itself when the operation leaves the list; later answers of the list repeat it.
  const seen = useRef(rows);
  useEffect(() => {
    if (seen.current === rows) return;
    const before = seen.current;
    seen.current = rows;
    if (id !== null && before !== null && rows !== null && listed === null && !before.some((entry) => entry.id === id)) reload();
  }, [rows, id, listed, reload]);

  const fresh = listed ?? data?.entry ?? null;
  useEffect(() => {
    if (fresh !== null) setKept({ deviceId, entry: fresh });
  }, [fresh, deviceId]);

  const last = kept?.deviceId === deviceId && kept.entry.id === id ? kept.entry : null;
  const keep = useCallback((entry: PatchHistoryEntry) => setKept({ deviceId, entry }), [deviceId]);
  return {
    entry: fresh ?? last,
    current: listed !== null || (data !== null && data.entry !== null && error === null),
    reading: read.loading && listed === null,
    readAgain: reload,
    keep,
  };
}
