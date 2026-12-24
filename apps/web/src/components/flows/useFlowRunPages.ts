import { useCallback, useEffect, useRef, useState } from 'react';
import { isTerminalFlowRunStatus, type FlowRunStatus, type FlowRunSummaryDto } from '@breeze/shared';
import { loadErrorFromThrown, type LoadError } from '../shared/states/loadError';
import { listFlowRuns } from './api';

const PAGE_SIZE = 50;
const POLL_MS = 10_000;
/** The most pages an address can ask for at once. Load more goes on from there. */
const MAX_RESTORED_PAGES = 20;

export interface FlowRunsQuery {
  flowId: string;
  /** Null when the address is not read yet, or names a status that does not exist: nothing is asked. */
  status: FlowRunStatus | '' | null;
  allOrgs: boolean;
  /** Whose runs the request is limited to by the header: another one is another list. */
  headerOrgId: string | null;
}

interface View {
  runs: FlowRunSummaryDto[];
  /** What the server counts for the filter; null until it has answered. */
  total: number | null;
  /** Runs that came in above the first one shown while more than one page is on screen. */
  newer: number;
  hasMore: boolean;
  loadingMore: boolean;
  /** The first page failed: there is nothing to show. */
  error: LoadError | null;
  /** A further page failed; what is loaded stays. */
  moreError: boolean;
  /** Reading again failed; what is loaded stays and may be old. */
  refreshError: LoadError | null;
  /** The person pressed Retry on `refreshError` and it has not answered yet. */
  retrying: boolean;
}

const LOADING: View = {
  runs: [], total: null, newer: 0, hasMore: false, loadingMore: false, error: null, moreError: false, refreshError: null, retrying: false,
};

interface Page {
  runs: FlowRunSummaryDto[];
  next: string | null;
}

const isActive = (page: Page) => page.runs.some((r) => !isTerminalFlowRunStatus(r.status));

/**
 * The runs of a flow, page after page, read again every 10 s while one of them
 * is active.
 *
 * Every page starts where the one before it ended, by the run's own key, so a run
 * that starts meanwhile moves nothing. With one page on screen the list follows
 * the newest run. With more, it stays at the run it started with and `newer` says
 * how many came in above it: the page neither jumps nor grows.
 */
export function useFlowRunPages(query: FlowRunsQuery, page: number, onPage: (page: number) => void) {
  const { flowId, status, allOrgs, headerOrgId } = query;
  const key = JSON.stringify([flowId, status, allOrgs, allOrgs ? null : headerOrgId]);
  const [attempt, setAttempt] = useState(0);
  const [settled, setSettled] = useState<{ key: string; view: View }>({ key, view: LOADING });
  const latest = useRef({ page, onPage });
  latest.current = { page, onPage };
  /** The number of pages this list has, or is about to have. */
  const loaded = useRef(page);
  const controls = useRef({ loadMore: () => {}, retry: () => {} });

  const startedKey = useRef(key);

  useEffect(() => {
    // What an earlier query left is not the answer to this one, also when it is chosen again.
    if (startedKey.current !== key) setSettled({ key, view: LOADING });
    startedKey.current = key;
    if (status === null) return undefined;
    let stopped = false;
    let busy = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let wantsPoll = false; // due while the browser tab was hidden
    let refreshDue = false;
    let pages: Page[] = [];
    let start: string | null = null; // reads the first page again from its first run
    let total: number | null = null;
    let newer = 0;
    let error: LoadError | null = null;
    let moreError = false;
    let refreshError: LoadError | null = null;
    let retrying = false;
    let countDue = true; // the next page read is to bring the total
    let target = Math.min(latest.current.page, MAX_RESTORED_PAGES);
    loaded.current = latest.current.page;

    /** The server counts every run of the flow for a total, so one read of a series asks for it. */
    const read = (cursor: string | null, withCount: boolean) =>
      listFlowRuns(flowId, {
        limit: PAGE_SIZE,
        ...(status ? { status } : {}),
        ...(cursor ? { cursor } : {}),
        ...(allOrgs ? { allOrgs } : {}),
        ...(withCount ? {} : { skipCount: true }),
      });
    const rowCount = () => pages.reduce((n, p) => n + p.runs.length, 0);
    /** Runs can have come in since the count: it is never less than what is on screen. */
    const atLeastShown = (n: number | null) => Math.max(n ?? 0, newer + rowCount() + (next() === null ? 0 : 1));
    const next = () => pages[pages.length - 1]?.next ?? null;
    const show = () => {
      const hasMore = next() !== null;
      setSettled({
        key,
        view: {
          runs: pages.flatMap((p) => p.runs), total, newer, hasMore, error, moreError, refreshError, retrying,
          loadingMore: hasMore && !moreError && target > pages.length,
        },
      });
    };

    /** Reads again up to the last page with an active run, and on until the pages after it join up. */
    const refresh = async () => {
      const many = pages.length > 1;
      const lastActive = pages.reduce((last, p, i) => (isActive(p) ? i : last), -1);
      const fresh: Page[] = [];
      let cursor = many ? start : null;
      let head: Awaited<ReturnType<typeof read>> | null = null;
      for (let i = 0; i < pages.length; i += 1) {
        const res = await read(cursor, i === 0);
        if (stopped) return;
        head ??= res;
        cursor = res.nextCursor ?? null;
        fresh.push({ runs: res.runs, next: cursor });
        if (cursor === null) break;
        if (i >= lastActive && cursor === pages[i]!.next) {
          fresh.push(...pages.slice(i + 1));
          break;
        }
      }
      if (!head) return;
      // Down to one page: it follows the newest run again.
      const above = many ? head.newer ?? 0 : 0;
      const toTop = fresh.length === 1 && above > 0;
      const top = toTop ? await read(null, false) : head;
      if (stopped) return;
      if (toTop) fresh[0] = { runs: top.runs, next: top.nextCursor ?? null };
      pages = fresh;
      newer = toTop ? 0 : above;
      total = atLeastShown(head.total);
      if (!many || toTop) start = top.startCursor;
    };

    const work = async () => {
      if (stopped || busy) return;
      busy = true;
      if (timer !== null) clearTimeout(timer);
      timer = null;
      wantsPoll = false;
      if (refreshDue && pages.length > 0) {
        try {
          await refresh();
          refreshError = null;
        } catch (err) {
          console.error('[useFlowRunPages] could not read the runs again', err);
          refreshError = loadErrorFromThrown(err);
        }
      }
      refreshDue = false;
      while (!stopped && !moreError && pages.length < target && (pages.length === 0 || next() !== null)) {
        const before = rowCount();
        const withCount = countDue;
        try {
          const res = await read(next(), withCount);
          if (stopped) return;
          countDue = false;
          if (pages.length === 0) start = res.startCursor;
          else if (withCount) newer = Math.max(0, (res.newer ?? 0) - before);
          pages.push({ runs: res.runs, next: res.nextCursor ?? null });
          total = atLeastShown(withCount ? res.total : total);
          error = null;
          show();
        } catch (err) {
          if (stopped) return;
          if (pages.length > 0) {
            console.error('[useFlowRunPages] could not load more runs', err);
            moreError = true;
          } else {
            error = loadErrorFromThrown(err);
          }
          break;
        }
      }
      if (stopped) return;
      busy = false;
      // Retry was pressed after this pass had read the list again.
      if (refreshDue) return void work();
      retrying = false;
      if (pages.length > 0 && !moreError) {
        target = pages.length;
        loaded.current = pages.length;
        if (latest.current.page !== pages.length) latest.current.onPage(pages.length);
      }
      show();
      // A failed list is not "no runs": keep trying while trying can help.
      const failure = error ?? refreshError;
      if (failure ? failure.retryable : pages.some(isActive)) {
        if (document.hidden) wantsPoll = true; // resumes from the visibilitychange handler
        else timer = setTimeout(poll, POLL_MS);
      }
    };
    const poll = () => {
      refreshDue = true;
      void work();
    };
    const onVisibility = () => {
      if (!document.hidden && wantsPoll) poll();
    };

    controls.current = {
      loadMore: () => {
        // After a failure, the pages that were asked for then.
        target = Math.max(target, pages.length + 1);
        moreError = false;
        countDue = true;
        show();
        void work();
      },
      retry: () => {
        error = null;
        retrying = refreshError !== null;
        refreshDue = true;
        show();
        void work();
      },
    };
    document.addEventListener('visibilitychange', onVisibility);
    void work();
    return () => {
      stopped = true;
      if (timer !== null) clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [key, attempt]); // `key` holds every part of the query

  // The address was changed from outside (Back, a pasted link).
  useEffect(() => {
    if (page !== loaded.current) setAttempt((n) => n + 1);
  }, [page]);

  const showNewest = useCallback(() => {
    latest.current.onPage(1);
    setSettled((s) => ({ ...s, view: LOADING }));
    setAttempt((n) => n + 1);
  }, []);
  const loadMore = useCallback(() => controls.current.loadMore(), []);
  const retry = useCallback(() => controls.current.retry(), []);
  // What was read for another query is never shown.
  const view = settled.key === key ? settled.view : LOADING;
  return { ...view, loading: view.total === null && view.error === null, loadMore, retry, showNewest };
}
