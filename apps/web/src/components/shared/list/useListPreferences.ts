import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { LIST_PAGE_SIZES, listPreferencesSchema, type ListPageSize } from '@breeze/shared';
import { saveListPreferences } from '../../../lib/listPreferences';
import { ensurePreferencesRead, useAuthStore, type UserPreferences } from '../../../stores/auth';
import type { ListPreferences } from './types';

const WRITE_DEBOUNCE_MS = 500;
const DEFAULT_PAGE_SIZE: ListPageSize = 50;
const MAX_PAGE_SIZE: ListPageSize = 200;
/** `listPreferencesSchema`'s cap on stored column entries. */
const MAX_STORED_COLUMNS = 120;
const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

export function listPreferencesStorageKey(userId: string, listId: string): string {
  return `breeze.list.${userId}.${listId}`;
}

export interface UseListPreferencesArgs {
  listId: string;
  /** Every column the list knows, in registry order. */
  columnIds: readonly string[];
  /** Visible by default, in this order. */
  defaultColumns: readonly string[];
  /** Always visible. */
  lockedColumns?: readonly string[];
  defaultPageSize?: ListPageSize;
}

export interface ListPreferencesApi {
  /**
   * False while the person, or what they saved, is still being read: nothing
   * is known to load or draw. True as well when that read failed; the list
   * then shows the defaults.
   */
  ready: boolean;
  /** Whose settings these are, and of which list; null while they are not read. The defaults of a failed read are no one's. */
  owner: string | null;
  preferences: ListPreferences;
  visibleColumnIds: string[];
  toggleColumn(id: string): void;
  /** Swaps with the previous or next visible column; `movable`, when given, limits that to the columns the table draws. */
  moveColumn(id: string, direction: -1 | 1, movable?: ReadonlySet<string>): void;
  /** Default columns, and no saved sort. */
  resetColumns(): void;
  setPageSize(size: ListPageSize): void;
  setSort(sort: { key: string; dir: 'asc' | 'desc' } | null): void;
}

type Sort = NonNullable<ListPreferences['sort']>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPageSize(value: unknown): value is ListPageSize {
  return (LIST_PAGE_SIZES as readonly unknown[]).includes(value);
}

function buildDefaults(args: UseListPreferencesArgs): ListPreferences {
  const known = new Set(args.columnIds);
  const first = args.defaultColumns.filter((id, i, all) => known.has(id) && all.indexOf(id) === i);
  const firstSet = new Set(first);
  const rest = args.columnIds.filter((id) => !firstSet.has(id));
  return {
    v: 1,
    columns: [
      ...first.map((id) => ({ id, visible: true })),
      ...rest.map((id) => ({ id, visible: false })),
    ],
    pageSize: args.defaultPageSize ?? DEFAULT_PAGE_SIZE,
  };
}

/**
 * Lenient read of whatever was stored; anything unusable yields the defaults.
 *
 * An entry for a column the list does not know right now is kept, in place,
 * but never shown: a list's columns can arrive after its first render or
 * depend on the organization (custom-field columns), and the user's choice
 * for such a column must survive until it is known again (#14049). Unknown
 * entries are dropped from the end when the stored list would pass its cap.
 */
function normalize(raw: unknown, args: UseListPreferencesArgs): ListPreferences {
  const defaults = buildDefaults(args);
  if (!isRecord(raw) || !Array.isArray(raw.columns)) return defaults;

  const known = new Set(args.columnIds);
  const defaultVisible = new Set(args.defaultColumns);
  const locked = new Set(args.lockedColumns ?? []);
  const seen = new Set<string>();
  const columns: ListPreferences['columns'] = [];
  for (const item of raw.columns) {
    if (!isRecord(item) || typeof item.id !== 'string' || typeof item.visible !== 'boolean') continue;
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    columns.push({ id: item.id, visible: item.visible || locked.has(item.id) });
  }
  for (const id of args.columnIds) {
    if (!seen.has(id)) columns.push({ id, visible: defaultVisible.has(id) || locked.has(id) });
  }
  for (let i = columns.length - 1; i >= 0 && columns.length > MAX_STORED_COLUMNS; i -= 1) {
    if (!known.has(columns[i]!.id)) columns.splice(i, 1);
  }

  let pageSize = defaults.pageSize;
  if (isPageSize(raw.pageSize)) pageSize = raw.pageSize;
  else if (typeof raw.pageSize === 'number' && raw.pageSize > MAX_PAGE_SIZE) pageSize = MAX_PAGE_SIZE;

  const candidate: Record<string, unknown> = { v: 1, columns, pageSize };
  if (isRecord(raw.sort)) candidate.sort = { key: raw.sort.key, dir: raw.sort.dir };
  const parsed = listPreferencesSchema.safeParse(candidate);
  if (parsed.success) return parsed.data;
  // A bad sort alone must not discard the rest.
  const withoutSort = listPreferencesSchema.safeParse({ v: 1, columns, pageSize });
  return withoutSort.success ? withoutSort.data : defaults;
}

/** Undefined when there is none, or none that can be read. */
function readLocal(userId: string, listId: string): unknown {
  try {
    const raw = window.localStorage.getItem(listPreferencesStorageKey(userId, listId));
    return raw === null ? undefined : JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function writeLocal(userId: string, listId: string, prefs: ListPreferences): void {
  try {
    window.localStorage.setItem(listPreferencesStorageKey(userId, listId), JSON.stringify(prefs));
  } catch {
    // storage unavailable or full: the server copy still carries it
  }
}

type Change = (prev: ListPreferences) => ListPreferences;

/** The settings in use, and whose they are. */
interface Held {
  userId: string | undefined;
  listId: string;
  /** What this person saved was read (it may be nothing). Until then nothing is stored. */
  known: boolean;
  prefs: ListPreferences;
  /** Changes made before it was, applied to `prefs` already and applied again to what is read. */
  waiting: Change[];
}

/** This browser's copy, or the account's one, or that neither is known yet. */
function readHeld(userId: string | undefined, args: UseListPreferencesArgs, waiting: Change[]): Held {
  const apply = (prefs: ListPreferences) => waiting.reduce((p, change) => normalize(change(p), args), prefs);
  const held = { userId, listId: args.listId, waiting };
  if (userId) {
    const local = readLocal(userId, args.listId);
    if (local !== undefined) return { ...held, known: true, prefs: apply(normalize(local, args)) };
    const user = useAuthStore.getState().user;
    if (user?.id === userId && user.preferences !== undefined) {
      const lists = (user.preferences as { lists?: unknown } | null)?.lists;
      return { ...held, known: true, prefs: apply(normalize(isRecord(lists) ? lists[args.listId] : undefined, args)) };
    }
  }
  return { ...held, known: false, prefs: apply(buildDefaults(args)) };
}

export function useListPreferences(args: UseListPreferencesArgs): ListPreferencesApi {
  // While React hydrates the server's HTML there is no user, whoever is signed in:
  // the first render is the server's, and the next one, before the paint, has the person.
  const userId = useAuthStore((s) => s.user?.id);
  const accountRead = useAuthStore((s) => s.user?.preferences !== undefined);
  const argsRef = useRef(args);
  argsRef.current = args;

  const [state, setHeld] = useState<Held>(() => readHeld(userId, args, []));
  let held = state;
  const moved = state.userId !== userId || state.listId !== args.listId;
  if (moved || (!state.known && accountRead)) {
    // A change waits for the person who made it, or for the first one known after it.
    const carried = state.listId === args.listId && (!moved || state.userId === undefined);
    const next = readHeld(userId, args, carried ? state.waiting : []);
    if (moved || next.known) {
      held = next;
      setHeld(next);
    }
  }
  const latest = useRef(held);
  latest.current = held;
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pending = useRef<{ userId: string; listId: string; prefs: ListPreferences } | null>(null);
  // The first failed write of a run toasts through runAction; later ones are quiet until a write succeeds.
  const hasFailed = useRef(false);

  const flush = useCallback(() => {
    if (timer.current) {
      clearTimeout(timer.current);
      timer.current = null;
    }
    const write = pending.current;
    pending.current = null;
    if (!write) return;
    const { listId, prefs } = write;
    const isSignedIn = () => useAuthStore.getState().user?.id === write.userId;
    // The request would go out as the person signed in now. This browser keeps the change.
    if (!isSignedIn()) return;
    const quiet = hasFailed.current;
    saveListPreferences(listId, prefs, quiet ? { quiet: true } : undefined).then(
      (saved) => {
        hasFailed.current = false;
        if (!isSignedIn()) return;
        const store = useAuthStore.getState();
        const current = (store.user?.preferences ?? {}) as Record<string, unknown>;
        const currentLists = isRecord(current.lists) ? current.lists : {};
        store.updateUser({
          preferences: { ...current, lists: { ...currentLists, [listId]: saved } } as UserPreferences,
        });
      },
      (err: unknown) => {
        hasFailed.current = true;
        console.warn(`[list] saving preferences for "${listId}" failed; kept in this browser`, err);
      },
    );
  }, []);

  const store = useCallback(
    (userId: string, listId: string, prefs: ListPreferences) => {
      writeLocal(userId, listId, prefs);
      if (pending.current && (pending.current.userId !== userId || pending.current.listId !== listId)) flush();
      pending.current = { userId, listId, prefs };
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(flush, WRITE_DEBOUNCE_MS);
    },
    [flush],
  );

  // The person whose account could not be read; a change asks again.
  const [unread, setUnread] = useState<string | null>(null);
  const readAccount = useCallback((forUser: string) => {
    ensurePreferencesRead().then(
      (read) => setUnread(read ? null : forUser),
      () => setUnread(forUser),
    );
  }, []);
  useEffect(() => {
    if (held.userId && !held.known) readAccount(held.userId);
  }, [held.userId, held.known, readAccount]);

  const commit = useCallback(
    (update: Change) => {
      const { userId, listId, known, prefs, waiting } = latest.current;
      // Read against the columns known now, so a column registered since the
      // last write is there to change (a custom field that loaded after mount).
      const next = normalize(update(normalize(prefs, argsRef.current)), argsRef.current);
      latest.current = { userId, listId, known, prefs: next, waiting: known ? waiting : [...waiting, update] };
      setHeld(latest.current);
      if (!userId) return;
      if (known) store(userId, listId, next);
      else readAccount(userId);
    },
    [store, readAccount],
  );

  // What waited is on top of what was saved: stored now, once.
  useIsomorphicLayoutEffect(() => {
    const { userId, listId, known, prefs, waiting } = latest.current;
    if (!userId || !known || waiting.length === 0) return;
    latest.current = { ...latest.current, waiting: [] };
    setHeld(latest.current);
    store(userId, listId, prefs);
  }, [held, store]);

  useEffect(() => flush, [flush]);

  const toggleColumn = useCallback(
    (id: string) => {
      if (argsRef.current.lockedColumns?.includes(id)) return;
      // What the person sees now decides, also when the change is applied to other settings later.
      const shown = normalize(latest.current.prefs, argsRef.current).columns.some((c) => c.id === id && c.visible);
      commit((p) => ({ ...p, columns: p.columns.map((c) => (c.id === id ? { ...c, visible: !shown } : c)) }));
    },
    [commit],
  );

  const moveColumn = useCallback(
    (id: string, direction: -1 | 1, movable?: ReadonlySet<string>) => {
      commit((p) => {
        const columns = [...p.columns];
        const from = columns.findIndex((c) => c.id === id);
        if (from < 0 || !columns[from]!.visible) return p;
        let to = from + direction;
        const skip = (i: number) => !columns[i]!.visible || (movable !== undefined && !movable.has(columns[i]!.id));
        while (to >= 0 && to < columns.length && skip(to)) to += direction;
        if (to < 0 || to >= columns.length) return p;
        [columns[from], columns[to]] = [columns[to]!, columns[from]!];
        return { ...p, columns };
      });
    },
    [commit],
  );

  // "Reset to defaults" also drops a saved sort: the list's own order is a default too.
  const resetColumns = useCallback(() => {
    commit((p) => {
      const { sort: _drop, ...rest } = p;
      return { ...rest, columns: buildDefaults(argsRef.current).columns };
    });
  }, [commit]);

  const setPageSize = useCallback(
    (size: ListPageSize) => commit((p) => ({ ...p, pageSize: size })),
    [commit],
  );

  const setSort = useCallback(
    (sort: Sort | null) =>
      commit((p) => {
        const { sort: _drop, ...rest } = p;
        return sort ? { ...rest, sort } : rest;
      }),
    [commit],
  );

  // The stored entry read against the columns known now: a column registered
  // after the first render takes its stored choice, or its default.
  const columnKey = args.columnIds.join('\u0000');
  const effective = useMemo(() => normalize(held.prefs, argsRef.current), [held.prefs, columnKey]);
  const known = useMemo(() => new Set(argsRef.current.columnIds), [columnKey]);

  return {
    ready: held.known || (userId !== undefined && unread === userId),
    owner: held.known ? listPreferencesStorageKey(held.userId!, held.listId) : null,
    preferences: effective,
    visibleColumnIds: effective.columns.filter((c) => c.visible && known.has(c.id)).map((c) => c.id),
    toggleColumn,
    moveColumn,
    resetColumns,
    setPageSize,
    setSort,
  };
}
