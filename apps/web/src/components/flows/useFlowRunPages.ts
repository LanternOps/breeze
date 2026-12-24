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
  refreshFailed: boolean;
}

const LOADING: View = {
  runs: [], total: null, newer: 0, hasMore: false, loadingMore: false, error: null, moreError: false, refreshFailed: false,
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

  useEffect(() => {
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
    let refreshFailed = false;
    let target = Math.min(latest.current.page, MAX_RESTORED_PAGES);
    loaded.current = latest.current.page;

    const read = (cursor: string | null) =>
      listFlowRuns(flowId, { limit: PAGE_SIZE, ...(status ? { status } : {}), ...(cursor ? { cursor } : {}), ...(allOrgs ? { allOrgs } : {}) });
    const next = () => pages[pages.length - 1]?.next ?? null;
    const show = () => {
      const hasMore = next() !== null;
      setSettled({
        key,
        view: {
          runs: pages.flatMap((p) => p.runs), total, newer, hasMore, error, moreError, refreshFailed,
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
        const res = await read(cursor);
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
      pages = fresh;
      total = head.total;
      newer = many ? head.newer : 0;
      if (!many) start = head.startCursor;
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
          refreshFailed = false;
        } catch (err) {
          console.error('[useFlowRunPages] could not read the runs again', err);
          refreshFailed = true;
        }
      }
      refreshDue = false;
      while (!stopped && pages.length < target && (pages.length === 0 || next() !== null)) {
        const before = pages.reduce((n, p) => n + p.runs.length, 0);
        try {
          const res = await read(next());
          if (stopped) return;
          if (pages.length === 0) start = res.startCursor;
          else newer = Math.max(0, res.newer - before);
          pages.push({ runs: res.runs, next: res.nextCursor ?? null });
          total = res.total;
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
      if (pages.length > 0 && !moreError) {
        target = pages.length;
        loaded.current = pages.length;
        if (latest.current.page !== pages.length) latest.current.onPage(pages.length);
      }
      show();
      // A failed list is not "no runs": keep trying while trying can help.
      if (pages.some(isActive) || refreshFailed || error?.retryable) {
        if (document.hidden) wantsPoll = true; // resumes from the visibilitychange handler
        else timer = setTimeout(poll, POLL_MS);
      }
    };
    const poll = () => {
      refreshDue = true;
      // A further page that failed waits for its own Retry.
      const wanted = target;
      if (moreError) target = pages.length;
      void work().finally(() => { if (moreError) target = Math.max(target, wanted); });
    };
    const onVisibility = () => {
      if (!document.hidden && wantsPoll) poll();
    };

    controls.current = {
      loadMore: () => {
        // After a failure the pages that were asked for then, else one more.
        target = moreError ? Math.max(target, pages.length + 1) : pages.length + 1;
        moreError = false;
        show();
        void work();
      },
      retry: () => {
        error = null;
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
