import { i18n } from '@/lib/i18n';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DeviceOption, DeviceOptionPage } from '@breeze/shared';
import { fetchWithAuth } from '../stores/auth';

const DEFAULT_LIMIT = 50;
const SEARCH_DEBOUNCE_MS = 250;
/**
 * Selected ids per request: they travel in the address, and a server answers
 * 431 once the request line and headers pass about 16 KB (39 characters an id).
 */
const INCLUDE_IDS_PER_REQUEST = 100;
const PARALLEL_REQUESTS = 4;

export type DeviceOptionsState =
  | 'loading'
  | 'ready'
  | 'empty'
  | 'error'
  | 'stale'
  | 'truncated';

export type UseDeviceOptionsInput = {
  search?: string;
  status?: string;
  /** A device status to leave out (#14388): the deployment picker leaves out quarantined devices. */
  excludeStatus?: string;
  siteId?: string;
  osType?: string;
  orgId?: string;
  /** The devices of every organization the caller can see, whatever the header shows. */
  allOrgs?: boolean;
  includeIds?: string[];
  limit?: number;
  enabled?: boolean;
  requireCompleteSet?: boolean;
};

export type UseDeviceOptionsResult = {
  options: DeviceOption[];
  page: DeviceOptionPage['page'] | null;
  state: DeviceOptionsState;
  error: Error | null;
  canSubmit: boolean;
  loadMore(): Promise<void>;
  retry(): void;
};

type InternalState = Omit<UseDeviceOptionsResult, 'canSubmit' | 'loadMore' | 'retry'>;

const INITIAL_STATE: InternalState = {
  options: [],
  page: null,
  state: 'loading',
  error: null,
};

function normalizeSearch(search: string | undefined): string {
  return search?.trim() ?? '';
}

function normalizeIncludeIds(ids: readonly string[] | undefined): string[] {
  return [...new Set((ids ?? []).map((id) => id.trim()).filter(Boolean))].sort();
}

function mergeOptions(current: readonly DeviceOption[], incoming: readonly DeviceOption[]): DeviceOption[] {
  const byId = new Map<string, DeviceOption>();
  for (const item of current) byId.set(item.id, item);
  for (const item of incoming) byId.set(item.id, item);
  return [...byId.values()];
}

const visibleLabel = (item: DeviceOption): string => (item.displayName?.trim() || item.hostname).toLowerCase();

/** The order the endpoint gives one page together with its hydrated ids. */
function compareOptions(left: DeviceOption, right: DeviceOption): number {
  const [a, b] = [visibleLabel(left), visibleLabel(right)];
  if (a !== b) return a < b ? -1 : 1;
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

function hasUnresolvedIds(options: readonly DeviceOption[], includeIds: readonly string[]): boolean {
  if (includeIds.length === 0) return false;
  const resolved = new Set(options.map((item) => item.id));
  return includeIds.some((id) => !resolved.has(id));
}

function settledState(
  options: readonly DeviceOption[],
  includeIds: readonly string[],
): DeviceOptionsState {
  if (hasUnresolvedIds(options, includeIds)) return 'truncated';
  return options.length === 0 ? 'empty' : 'ready';
}

async function responseError(response: Response): Promise<Error> {
  let detail = '';
  try {
    const body = await response.json() as { error?: unknown; message?: unknown };
    const candidate = body.error ?? body.message;
    if (typeof candidate === 'string') detail = candidate;
  } catch {
    // A status is still enough to produce a stable, actionable error.
  }
  return new Error(detail || i18n.t('common:listReadErrors.devicesStatus', { status: response.status }));
}

function isDeviceOptionPage(value: unknown): value is DeviceOptionPage {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<DeviceOptionPage>;
  return Array.isArray(candidate.data)
    && !!candidate.page
    && typeof candidate.page === 'object'
    && typeof candidate.page.hasMore === 'boolean'
    && typeof candidate.page.total === 'number';
}

export function useDeviceOptions(input: UseDeviceOptionsInput = {}): UseDeviceOptionsResult {
  const rawSearch = normalizeSearch(input.search);
  const [debouncedSearch, setDebouncedSearch] = useState(rawSearch);
  const includeIdsKey = normalizeIncludeIds(input.includeIds).join(',');
  const includeIds = useMemo(
    () => includeIdsKey ? includeIdsKey.split(',') : [],
    [includeIdsKey],
  );
  const enabled = input.enabled ?? true;
  const allOrgs = input.allOrgs ?? false;
  const orgId = allOrgs ? undefined : input.orgId;
  const limit = input.limit ?? DEFAULT_LIMIT;

  const [state, setState] = useState<InternalState>(INITIAL_STATE);
  const stateRef = useRef(state);
  stateRef.current = state;
  const [retryGeneration, setRetryGeneration] = useState(0);
  const requestGeneration = useRef(0);
  const activeController = useRef<AbortController | null>(null);
  const loadingMore = useRef(false);
  const settledScopeKey = useRef<string | null>(null);
  /** The organization and site the current options were resolved in. */
  const resolvedIn = useRef<string | null>(null);
  const observedRetryGeneration = useRef(0);
  const pendingSearch = useRef(false);

  const resolutionScopeKey = [allOrgs ? '*' : orgId ?? '', input.siteId ?? ''].join('\u0000');
  const supportingScopeKey = [
    debouncedSearch,
    input.status ?? '',
    input.excludeStatus ?? '',
    input.siteId ?? '',
    input.osType ?? '',
    allOrgs ? '*' : orgId ?? '',
    String(limit),
    enabled ? 'enabled' : 'disabled',
  ].join('\u0000');

  // Search changes invalidate the old supporting scope immediately, while the
  // network request itself remains debounced. That prevents a user from
  // submitting labels from the old search during the debounce window.
  useEffect(() => {
    if (rawSearch === debouncedSearch) {
      if (!pendingSearch.current) return;
      pendingSearch.current = false;
      if (settledScopeKey.current === supportingScopeKey) {
        setState((current) => ({
          ...current,
          state: settledState(current.options, includeIds),
          error: null,
        }));
      } else {
        // The request invalidated by the abandoned search had not settled (or
        // another scope field also changed), so restart the current query.
        setRetryGeneration((generation) => generation + 1);
      }
      return;
    }

    pendingSearch.current = true;
    requestGeneration.current += 1;
    activeController.current?.abort();
    activeController.current = null;
    setState((current) => ({
      ...current,
      state: current.options.length > 0 ? 'stale' : 'loading',
      error: null,
    }));

    const timeout = window.setTimeout(() => {
      pendingSearch.current = false;
      setDebouncedSearch(rawSearch);
    }, SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timeout);
  }, [rawSearch, debouncedSearch, includeIds, supportingScopeKey]);

  const requestKey = [
    supportingScopeKey,
    includeIdsKey,
    String(retryGeneration),
  ].join('\u0000');

  const buildUrl = useCallback(({ cursor, ids = [] }: { cursor?: string; ids?: readonly string[] }) => {
    const params = new URLSearchParams();
    params.set('limit', String(limit));
    if (debouncedSearch) params.set('search', debouncedSearch);
    if (input.status) params.set('status', input.status);
    if (input.excludeStatus) params.set('excludeStatus', input.excludeStatus);
    if (input.siteId) params.set('siteId', input.siteId);
    if (input.osType) params.set('osType', input.osType);
    if (orgId) params.set('orgId', orgId);
    if (ids.length > 0) params.set('includeIds', ids.join(','));
    if (cursor) params.set('cursor', cursor);
    return `/devices/options?${params.toString()}`;
  }, [debouncedSearch, input.excludeStatus, orgId, input.osType, input.siteId, input.status, limit]);

  /** Selected devices by id, whatever the search, status or OS: only the organization and site bound them. */
  const buildHydrationUrl = useCallback((ids: readonly string[]) => {
    const params = new URLSearchParams({ limit: '1', includeIds: ids.join(',') });
    if (input.siteId) params.set('siteId', input.siteId);
    if (orgId) params.set('orgId', orgId);
    return `/devices/options?${params.toString()}`;
  }, [orgId, input.siteId]);

  const request = useCallback(
    (url: string, signal: AbortSignal) => fetchWithAuth(url, { signal, ...(allOrgs ? { skipOrgIdInjection: true } : {}) }),
    [allOrgs],
  );

  useEffect(() => {
    const isRetry = retryGeneration !== observedRetryGeneration.current;
    observedRetryGeneration.current = retryGeneration;

    // Selecting rows that are already loaded must not issue a hydration query.
    // Besides avoiding needless work, this keeps an exhaustive 10k-row
    // selection from being resolved id by id.
    const loadedIds = new Set(stateRef.current.options.map((option) => option.id));
    const selectionAlreadyResolved = includeIds.every((id) => loadedIds.has(id));
    if (
      enabled
      && !isRetry
      && settledScopeKey.current === supportingScopeKey
      && selectionAlreadyResolved
    ) {
      const controller = new AbortController();
      activeController.current = controller;
      setState((current) => ({
        ...current,
        state: settledState(current.options, includeIds),
        error: null,
      }));
      return () => controller.abort();
    }

    const generation = ++requestGeneration.current;
    activeController.current?.abort();
    loadingMore.current = false;

    if (!enabled) {
      activeController.current = null;
      settledScopeKey.current = null; // the rows go, so nothing is settled: enabling reads them again
      setState({
        options: [],
        page: null,
        state: includeIds.length > 0 ? 'truncated' : 'empty',
        error: null,
      });
      return;
    }

    const controller = new AbortController();
    activeController.current = controller;
    setState((current) => ({
      ...current,
      state: current.options.length > 0 ? 'stale' : 'loading',
      error: null,
    }));

    const superseded = () => generation !== requestGeneration.current || controller.signal.aborted;
    const read = async (url: string): Promise<DeviceOptionPage> => {
      const response = await request(url, controller.signal);
      if (!response.ok) throw await responseError(response);
      const body: unknown = await response.json();
      if (!isDeviceOptionPage(body)) throw new Error(i18n.t('common:listReadErrors.devicesMalformed'));
      return body;
    };

    const run = async () => {
      try {
        const first = await read(buildUrl({ ids: includeIds.slice(0, INCLUDE_IDS_PER_REQUEST) }));
        if (superseded()) return;

        // The selected devices that neither the page nor the first request's ids
        // hold. Rows already read in this organization and site serve again, so
        // that a search does not resolve a large selection anew; Retry does.
        const listed = new Set(first.data.map((item) => item.id));
        const reusable = new Map(
          !isRetry && resolvedIn.current === resolutionScopeKey
            ? stateRef.current.options.map((option) => [option.id, option])
            : [],
        );
        const unlisted = includeIds.slice(INCLUDE_IDS_PER_REQUEST).filter((id) => !listed.has(id));
        const missing = unlisted.filter((id) => !reusable.has(id));
        const wanted = new Set(missing);
        const chunks: string[][] = [];
        for (let i = 0; i < missing.length; i += INCLUDE_IDS_PER_REQUEST) {
          chunks.push(missing.slice(i, i + INCLUDE_IDS_PER_REQUEST));
        }
        const hydrated: DeviceOption[] = unlisted.flatMap((id) => reusable.get(id) ?? []);
        for (let i = 0; i < chunks.length; i += PARALLEL_REQUESTS) {
          const pages = await Promise.all(
            chunks.slice(i, i + PARALLEL_REQUESTS).map((ids) => read(buildHydrationUrl(ids))),
          );
          if (superseded()) return;
          // `limit=1` also returns a row of the unfiltered list; it is not part of this one.
          for (const page of pages) hydrated.push(...page.data.filter((item) => wanted.has(item.id)));
        }
        const options = mergeOptions(first.data, hydrated);
        if (hydrated.length > 0) options.sort(compareOptions);

        settledScopeKey.current = supportingScopeKey;
        resolvedIn.current = resolutionScopeKey;
        setState({
          options,
          page: first.page,
          state: settledState(options, includeIds),
          error: null,
        });
      } catch (error) {
        if (superseded()) return;
        setState((current) => ({
          ...current,
          state: 'error',
          error: error instanceof Error ? error : new Error(i18n.t('common:listReadErrors.devices')),
        }));
      }
    };

    void run();
    return () => controller.abort();
  }, [requestKey, request, buildUrl, buildHydrationUrl, enabled, includeIds, retryGeneration, resolutionScopeKey, supportingScopeKey]);

  const loadMore = useCallback(async () => {
    const cursor = state.page?.nextCursor;
    const controller = activeController.current;
    if (!enabled || !cursor || !controller || controller.signal.aborted || loadingMore.current) return;

    loadingMore.current = true;
    const generation = requestGeneration.current;
    try {
      // The selected devices are resolved already, so a later page is read without them.
      const response = await request(buildUrl({ cursor }), controller.signal);
      if (generation !== requestGeneration.current) return;
      if (!response.ok) throw await responseError(response);

      const body: unknown = await response.json();
      if (generation !== requestGeneration.current) return;
      if (!isDeviceOptionPage(body)) throw new Error(i18n.t('common:listReadErrors.devicesMalformed'));

      setState((current) => {
        const options = mergeOptions(current.options, body.data);
        return {
          options,
          page: body.page,
          state: settledState(options, includeIds),
          error: null,
        };
      });
    } catch (error) {
      if (generation !== requestGeneration.current || controller.signal.aborted) return;
      setState((current) => ({
        ...current,
        state: 'error',
        error: error instanceof Error ? error : new Error(i18n.t('common:listReadErrors.devices')),
      }));
    } finally {
      if (generation === requestGeneration.current) loadingMore.current = false;
    }
  }, [buildUrl, request, enabled, includeIds, state.page?.nextCursor]);

  const retry = useCallback(() => {
    setState((current) => ({
      ...current,
      state: current.options.length > 0 ? 'stale' : 'loading',
      error: null,
    }));
    setRetryGeneration((generation) => generation + 1);
  }, []);

  const settled = state.state !== 'error' && state.state !== 'loading' && state.state !== 'stale';
  // Rows of another search are stale, also when a request for that search
  // answers while the new one is still debounced.
  const resultState = settled && rawSearch !== debouncedSearch
    ? 'stale'
    : settled && input.requireCompleteSet && state.page?.hasMore
      ? 'truncated'
      : state.state;
  const canSubmit = resultState === 'ready' || resultState === 'empty';

  return {
    options: state.options,
    page: state.page,
    state: resultState,
    error: state.error,
    canSubmit,
    loadMore,
    retry,
  };
}
