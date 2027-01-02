import { useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { LIST_PAGE_SIZES } from '@breeze/shared';
import { i18n } from '@/lib/i18n';
import { withRequestLimit } from '../../../hooks/requestLimit';
import { loadErrorFromThrown } from '../states/loadError';
import type { ListColumn, ListLoadError, ListQueryState, ListSource } from './types';

/** Filter and search wait this long after the last change before they reach the server. */
export const QUERY_DEBOUNCE_MS = 300;
/** A total is reused across page turns of the same query for this long. */
export const TOTAL_REUSE_MS = 30_000;
/**
 * A page without an answer fails after this long. `fetchWithAuth` sets no limit of its own once it is
 * given a signal; a minute is what the server allows one database query, and some lists send several.
 */
export const LIST_READ_LIMIT_MS = 60_000;

export interface ListData<Row, Q> {
  rows: Row[];
  total: number | null;
  /** False until the first page arrived (or the list is not loading at all). */
  loaded: boolean;
  /** A load is running; with `loaded`, it is a refetch over the rows shown. */
  loading: boolean;
  error: ListLoadError | null;
  /** The server query of the rows shown, as sent. Null for a static source. */
  query: Q | null;
  /** The list state the rows shown were loaded for (sort, page, …); null before the first page. */
  shownState: ListQueryState | null;
  /** The rows shown answer the query asked now; false while other ones are on their way. */
  answered: boolean;
  /**
   * The rows shown are of the filter, search, class, groups and scope asked for
   * now. False while an earlier set is still on screen: nothing may act on
   * those rows, or on the query they were read with, as the current list.
   */
  current: boolean;
  /** Every row a static source has for this state, over all pages; null for a server source. */
  matching: Row[] | null;
  /** `matching` in the order shown; null for a server source. */
  sorted: Row[] | null;
  /** The list state of the request `error` answers; null without an error. */
  errorState: ListQueryState | null;
  /** The last re-read failed, so the rows shown may be old. Null when they are not. */
  stale: { retry(): unknown; retrying: boolean } | null;
  retry(): void;
}

const LOAD_ERROR_KINDS = new Set<ListLoadError['kind']>(['forbidden', 'timeout', 'invalid', 'network']);

/**
 * `code`: why the server refused. Its own sentence is English, so it is never passed on: the list
 * says the app's sentence for the code, made at drawing, or its general one for a refusal.
 */
type Failure = ListLoadError & { code?: string };

function inWords(failure: Failure | null): ListLoadError | null {
  if (!failure?.code) return failure;
  const { code, ...error } = failure;
  return i18n.exists(`errors:${code}`) ? { ...error, message: i18n.t(/* i18n-dynamic */ `errors:${code}`) } : error;
}

/** The list's error for what its source gave; null when there is nothing to show (`loadErrorFromThrown`). */
function toLoadError(err: unknown): Failure | null {
  if (typeof err === 'object' && err !== null) {
    const { kind, message, refused, retryable } = err as { kind?: unknown; message?: unknown; refused?: unknown; retryable?: unknown };
    // A `LoadError` (it has `retryable`) of a refusal holds the server's sentence, not one of the page.
    const fromServer = kind === 'forbidden' && typeof retryable === 'boolean';
    if (!fromServer && typeof kind === 'string' && LOAD_ERROR_KINDS.has(kind as ListLoadError['kind'])) {
      return {
        kind: kind as ListLoadError['kind'],
        message: typeof message === 'string' ? message : '',
        ...(refused === 'sort' ? { refused: 'sort' as const } : {}),
      };
    }
  }
  const shared = loadErrorFromThrown(err);
  if (shared === null) return null;
  const { kind, retryable, message, code } = shared;
  if (kind === 'forbidden') return { kind, message: '', ...(code ? { code } : {}) };
  if (kind === 'timeout') return { kind, message: message ?? '' };
  if (!retryable) return { kind: 'invalid', message: message ?? '' };
  // Not the error's own text, which is for a developer.
  return { kind: 'network', message: message ?? '' };
}

/** The server said no, and a second try of the same read gets the same answer: no access, or what was asked about is gone. */
const isRefusal = (error: ListLoadError | null): boolean => error?.kind === 'forbidden' || error?.kind === 'invalid';

function isAbort(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'AbortError';
}

/**
 * `state` as the server should see it: a change to filter or search waits
 * until they have been still for `QUERY_DEBOUNCE_MS` (and holds every other
 * change with it, so a page reset does not fetch the old search); anything
 * else applies at once. Before the list is live (and in the render where it
 * goes live) nothing is held, so the state adopted from the URL loads at once.
 */
function useSettledState(state: ListQueryState, live: boolean): ListQueryState {
  const settledRef = useRef(state);
  const stateRef = useRef(state);
  stateRef.current = state;
  const wasLive = useRef(false);
  const [, bump] = useReducer((n: number) => n + 1, 0);

  const textOf = (s: ListQueryState) => JSON.stringify([s.filter, s.search]);
  if (!live || !wasLive.current || textOf(state) === textOf(settledRef.current)) settledRef.current = state;
  const pending = textOf(state) !== textOf(settledRef.current);
  const key = JSON.stringify(state);

  useEffect(() => {
    wasLive.current = live;
  }, [live]);

  useEffect(() => {
    if (!pending) return undefined;
    const timer = setTimeout(() => {
      settledRef.current = stateRef.current;
      bump();
    }, QUERY_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [pending, key]);

  return settledRef.current;
}

function compareValues(a: string | number | null, b: string | number | null): number {
  if (a === b) return 0;
  if (a === null) return 1; // blanks last
  if (b === null) return -1;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' });
}

/**
 * Loads the list's page. A server source gets one request at a time (a new
 * query aborts the old one), filter and search debounced, and the last total
 * reused for `TOTAL_REUSE_MS` across page turns of the same query. A static
 * source is sorted by the column's `exportValue` and sliced in the browser.
 */
export function useListData<Row, Q>({
  source,
  state,
  columns,
  dataKey,
  enabled,
  refreshToken = 0,
}: {
  source: ListSource<Row, Q>;
  state: ListQueryState;
  columns: readonly ListColumn<Row>[];
  /**
   * What the rows are of beyond the list's own state: the organization scope
   * and the source's arguments. A change reloads, and the rows loaded for
   * another key are never shown (the loading state shows instead).
   */
  dataKey: string;
  enabled: boolean;
  /** A change reads the page shown again without a loading state (server sources only). */
  refreshToken?: number;
}): ListData<Row, Q> {
  const settled = useSettledState(state, enabled);
  const [reloadToken, setReloadToken] = useState(0);
  const [result, setResult] = useState<{
    rows: Row[];
    total: number | null;
    query: Q | null;
    state: ListQueryState;
    dataKey: string;
    setKey: string;
    queryKey: string;
  } | null>(null);
  const [loading, setLoading] = useState(false);
  const [failure, setFailure] = useState<{ error: Failure; state: ListQueryState } | null>(null);
  // Made again for each language, and the same object between two drawings.
  const error = useMemo(() => inWords(failure?.error ?? null), [failure, i18n.language]);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  // Presses of the Retry above old rows: each is one more quiet re-read.
  const [rereads, setRereads] = useState(0);
  // The change (`refreshToken`) that the newest read was started with or after. One that
  // comes while a page is on its way is owed a read, which follows once that page is there.
  const readChange = useRef(refreshToken);
  const [pagesRead, setPagesRead] = useState(0);
  const totalCache = useRef<{ key: string; total: number; at: number } | null>(null);
  const sourceRef = useRef(source);
  sourceRef.current = source;

  const server = source.kind === 'server' ? source : null;
  // Which set of rows a state asks for: its query without order, place and
  // columns. The query rather than the state itself, so a change the server
  // never sees (a space typed after the search) does not count as another set,
  // and one it sees through the source (a review state) does. Asked before the
  // queries below: a source may note the columns it was last asked for.
  const setKeyOf = (s: ListQueryState) =>
    server
      ? JSON.stringify(server.toServerQuery({ ...s, page: 1, pageSize: LIST_PAGE_SIZES[0], sort: null, columns: undefined, includeTotal: true }))
      : '';
  const askedKey = setKeyOf(state);
  const settledKey = settled === state ? askedKey : setKeyOf(settled);
  // Keyed on the query the source builds, so a preset change reloads too.
  const queryKey = server ? JSON.stringify(server.toServerQuery({ ...settled, includeTotal: true })) : '';
  const totalKey = server
    ? JSON.stringify([dataKey, server.toServerQuery({ ...settled, page: 1, sort: null, includeTotal: true })])
    : '';

  useEffect(() => {
    const current = sourceRef.current;
    if (!enabled || current.kind !== 'server') return undefined;
    const cached = totalCache.current;
    const reuse = cached !== null && cached.key === totalKey && Date.now() - cached.at < TOTAL_REUSE_MS;
    const query = current.toServerQuery({ ...settled, includeTotal: !reuse });
    const controller = new AbortController();
    readChange.current = refreshToken;
    setLoading(true);
    setFailure(null);
    withRequestLimit(controller.signal, (signal) => current.load(query, signal), LIST_READ_LIMIT_MS).then(
      (page) => {
        if (controller.signal.aborted) return;
        let total = page.total;
        if (total === null && reuse) total = cached.total;
        else if (total !== null) totalCache.current = { key: totalKey, total, at: Date.now() };
        setResult({ rows: page.rows, total, query, state: settled, dataKey, setKey: settledKey, queryKey });
        setFailure(null);
        setRefreshFailed(false);
        setLoading(false);
        setPagesRead((n) => n + 1);
      },
      (err: unknown) => {
        if (controller.signal.aborted || isAbort(err)) return;
        const failed = toLoadError(err);
        setFailure(failed && { error: failed, state: settled });
        setLoading(false);
      },
    );
    return () => controller.abort();
    // `settled` and `source` are left out on purpose: `queryKey` covers the part of
    // `settled` the server sees, and the source object may be rebuilt every render.
    // `refreshToken` is only noted here; a change of it is the quiet re-read's.
  }, [enabled, queryKey, totalKey, dataKey, reloadToken]);

  // The quiet re-read. Its request ends when the query changes: that load wins. It runs after
  // the effect above, so a load that starts in the same commit has the change already.
  const readPress = useRef(rereads);
  // After a refusal it reads too: there is no Retry, so a change is the only way back to the rows.
  const quietReady = !loading && (isRefusal(error) || (result !== null && result.dataKey === dataKey && error === null));
  useEffect(() => {
    // A press during a load is answered by that load; a change is not, so it stays owed.
    const pressed = readPress.current !== rereads;
    readPress.current = rereads;
    if (!pressed && readChange.current === refreshToken) return undefined;
    const current = sourceRef.current;
    if (!enabled || !quietReady || current.kind !== 'server') return undefined;
    readChange.current = refreshToken;
    const query = current.toServerQuery({ ...settled, includeTotal: true });
    const controller = new AbortController();
    setRefreshing(true);
    withRequestLimit(controller.signal, (signal) => current.load(query, signal), LIST_READ_LIMIT_MS).then(
      (page) => {
        if (controller.signal.aborted) return;
        setRefreshing(false);
        setRefreshFailed(false);
        setFailure(null);
        if (page.total !== null) totalCache.current = { key: totalKey, total: page.total, at: Date.now() };
        setResult((shown) => ({
          rows: page.rows, total: page.total ?? (shown?.dataKey === dataKey && shown.setKey === settledKey ? shown.total : null), query, state: settled, dataKey, setKey: settledKey, queryKey,
        }));
      },
      (err: unknown) => {
        if (controller.signal.aborted) return;
        setRefreshing(false);
        if (isAbort(err)) return;
        const failed = toLoadError(err);
        if (failed && isRefusal(failed)) {
          // Nothing that was read before may stay: the list ends as after a first load that is refused.
          totalCache.current = null;
          setResult(null);
          setRefreshFailed(false);
          setFailure({ error: failed, state: settled });
          return;
        }
        console.warn('[list] re-reading the rows failed; the ones shown stay', err);
        // An ended session has nothing to say here: the login page is on its way.
        if (failed) setRefreshFailed(true);
      },
    );
    return () => {
      controller.abort();
      setRefreshing(false);
    };
    // `quietReady` and `settled` are read at the time of the change only.
    // `pagesRead` counts the loads that ended well: after an error the change waits for Retry, or for the next one.
  }, [refreshToken, rereads, pagesRead, enabled, queryKey, totalKey, dataKey, reloadToken]);

  const matches = source.kind === 'static' ? source.matches : undefined;
  const allRows = source.kind === 'static' ? source.rows : null;
  const staticKey = matches ? JSON.stringify([state.filter, state.search, state.cls, state.groupIds]) : '';
  const staticRows = useMemo(
    () => (allRows && matches ? allRows.filter((row) => matches(row, state)) : allRows),
    // `staticKey` is the part of `state` a row is matched on.
    [allRows, matches, staticKey],
  );
  const whole = source.kind === 'static' && source.whole === true;
  const warned = useRef(false);
  useEffect(() => {
    if (!staticRows || whole || warned.current || staticRows.length <= state.pageSize) return;
    warned.current = true;
    if (import.meta.env.DEV) {
      console.warn(
        `[list] a static source holds ${staticRows.length} rows, more than one page (${state.pageSize}); give the list a server source so it sorts and pages on the server.`,
      );
    }
  }, [staticRows, whole, state.pageSize]);

  const sortedRows = useMemo(() => {
    if (!staticRows) return null;
    const sortColumn = state.sort ? columns.find((c) => c.sortKey === state.sort?.key && c.exportValue) : undefined;
    if (state.sort && sortColumn?.exportValue) {
      const value = sortColumn.exportValue;
      const sign = state.sort.dir === 'asc' ? 1 : -1;
      return [...staticRows].sort((a, b) => {
        const va = value(a);
        const vb = value(b);
        // Blanks stay last in both directions.
        if (va === null || vb === null) return compareValues(va, vb);
        return sign * compareValues(va, vb);
      });
    }
    return staticRows;
  }, [columns, staticRows, state.sort?.key, state.sort?.dir]);
  const staticPage = useMemo(() => {
    if (!sortedRows) return null;
    const start = (state.page - 1) * state.pageSize;
    return { rows: sortedRows.slice(start, start + state.pageSize), total: sortedRows.length };
  }, [sortedRows, state.page, state.pageSize]);

  const retry = () => {
    // A static source is loaded by its page, so the page retries.
    if (sourceRef.current.kind === 'static') {
      sourceRef.current.onRetry?.();
      return;
    }
    // A retry is also how a page refreshes after a change, so it counts again.
    totalCache.current = null;
    setReloadToken((n) => n + 1);
  };

  if (staticPage && source.kind === 'static') {
    const staticLoading = source.loading === true;
    const staleError = source.staleError ? toLoadError(source.staleError) : null;
    // As from a server source: nothing that was read before stays after a refusal.
    const refused = isRefusal(staleError);
    const staticError = inWords(source.error ? toLoadError(source.error) : refused ? staleError : null);
    return {
      rows: refused ? [] : staticPage.rows,
      total: refused ? null : staticPage.total,
      // The first fetch has not answered yet: the loading state, not "empty".
      loaded: !refused && !(staticLoading && source.rows.length === 0),
      loading: staticLoading,
      error: staticError,
      query: null,
      shownState: state,
      answered: true,
      current: true,
      matching: staticRows,
      sorted: sortedRows,
      errorState: staticError ? state : null,
      stale: staleError && !refused ? { retry: () => source.onRetry?.(), retrying: staticLoading } : null,
      retry,
    };
  }
  // Rows of another organization scope or source are never shown as this one's.
  const current = result !== null && result.dataKey === dataKey ? result : null;
  return {
    rows: current?.rows ?? [],
    total: current?.total ?? null,
    loaded: current !== null,
    loading: enabled && loading,
    error,
    query: current?.query ?? null,
    shownState: current?.state ?? null,
    answered: current !== null && settled === state && current.queryKey === queryKey,
    current: current !== null && current.setKey === askedKey,
    matching: null,
    sorted: null,
    errorState: failure?.state ?? null,
    stale: refreshFailed && current ? { retry: () => setRereads((n) => n + 1), retrying: refreshing } : null,
    retry,
  };
}
