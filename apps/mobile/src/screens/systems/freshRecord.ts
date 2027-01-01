/**
 * The server's copy of the one record a detail page shows.
 *
 * A page is opened with the row it was tapped on, which may be an hour old or
 * hold a few fields only. This keeps what the server said last, under two rules:
 *
 * - An older answer never replaces a newer one, whatever order they arrive in.
 * - A change this page made (`amend`) is newer than every read already under
 *   way, so a read from before it cannot bring the old state back.
 *
 * Pure: no React, so the order of answers is testable.
 */
export interface FreshRecordSnapshot<T> {
  id: string;
  /** Null until the first read of this id lands. */
  record: T | null;
  reading: boolean;
  /** The reason of the last read, where it failed. Cleared by the next one that succeeds. */
  failure: unknown | null;
}

export interface FreshRecord<T> {
  /** Show another record. The same id changes nothing. */
  open: (id: string) => void;
  /** Read the open record again. Resolves to what this read got, or null. */
  refresh: () => Promise<T | null>;
  /** Apply a change this app made to the record with this id. */
  amend: (id: string, change: (record: T | null) => T) => void;
  getSnapshot: () => FreshRecordSnapshot<T>;
  subscribe: (listener: () => void) => () => void;
}

export function createFreshRecord<T>(read: (id: string) => Promise<T>): FreshRecord<T> {
  let snapshot: FreshRecordSnapshot<T> = { id: '', record: null, reading: false, failure: null };
  const listeners = new Set<() => void>();
  // Order of the reads by when they were ASKED, not by when they answer.
  let asked = 0;
  let shown = 0;

  const set = (next: Partial<FreshRecordSnapshot<T>>) => {
    snapshot = { ...snapshot, ...next };
    for (const listener of listeners) listener();
  };

  return {
    open(id) {
      if (id === snapshot.id) return;
      // Reads of the record before are asked earlier than this.
      shown = ++asked;
      set({ id, record: null, reading: Boolean(id), failure: null });
    },

    async refresh() {
      const { id } = snapshot;
      if (!id) return null;
      const turn = ++asked;
      if (!snapshot.reading) set({ reading: true });
      try {
        const record = await read(id);
        if (snapshot.id !== id) return null;
        const last = turn === asked;
        if (turn > shown) {
          shown = turn;
          set(last ? { record, reading: false, failure: null } : { record });
        }
        return record;
      } catch (failure) {
        if (turn === asked && snapshot.id === id) set({ reading: false, failure: failure ?? true });
        return null;
      }
    },

    amend(id, change) {
      if (snapshot.id !== id) return;
      shown = ++asked;
      set({ record: change(snapshot.record), reading: false, failure: null });
    },

    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
