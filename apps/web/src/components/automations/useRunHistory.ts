import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchWithAuth } from '@/stores/auth';
import type { AutomationRun } from './AutomationRunHistory';
import { toRunHistoryRun } from './automationRunData';

/** Where a run history reads its runs from. */
export type RunHistoryTrigger = {
  id: string;
  kind: 'schedule' | 'event' | 'webhook';
  cron?: string;
  timezone?: string;
  eventType?: string;
};

/** One trigger's events on one UTC day: covered by a run, or dropped by the rate limit. */
export type TriggerCounter = { triggerKey: string; day: string; covered: number; dropped: number };

export type RunHistorySource =
  | { kind: 'automation'; id: string }
  | {
      kind: 'config_policy_item';
      policyId: string;
      itemKey: string;
      itemName: string;
      /** The item's triggers, so runs can be labelled by trigger. */
      triggers?: RunHistoryTrigger[];
    }
  /** Every run of a policy, including runs recorded under a name only. */
  | { kind: 'config_policy'; policyId: string; triggers?: RunHistoryTrigger[] };

const POLL_MS = 4000;

/** Position of the next older page: a page number or a run-id cursor. */
type Next = { page: number } | { cursor: string } | null;

function pageUrl(source: RunHistorySource, next: Next): string {
  if (source.kind === 'automation') {
    const base = `/automations/${source.id}/runs`;
    return next && 'page' in next ? `${base}?page=${next.page}` : base;
  }
  const params = new URLSearchParams();
  if (source.kind === 'config_policy_item') params.set('itemKey', source.itemKey);
  if (next && 'cursor' in next) params.set('cursor', next.cursor);
  const query = params.toString();
  return `/configuration-policies/${source.policyId}/automation-runs${query ? `?${query}` : ''}`;
}

type Page = { runs: AutomationRun[]; next: Next; counters: TriggerCounter[] };
type PageFailure = 'invalid_cursor' | 'forbidden' | null;

async function fetchPage(source: RunHistorySource, ownerName: string, at: Next): Promise<Page | PageFailure> {
  try {
    const response = await fetchWithAuth(pageUrl(source, at));
    const body = await response.json().catch(() => null);
    if (response.status === 403) return 'forbidden';
    if (!response.ok) return body?.code === 'invalid_cursor' ? 'invalid_cursor' : null;
    const rows: unknown = body?.data ?? body?.runs;
    if (!Array.isArray(rows)) return null;
    const owner = { id: source.kind === 'automation' ? source.id : '', name: ownerName };
    const { page, limit, total, nextCursor } = body?.pagination ?? {};
    let next: Next = null;
    if (source.kind === 'automation') {
      if (typeof page === 'number' && typeof limit === 'number' && page * limit < total) next = { page: page + 1 };
    } else if (typeof nextCursor === 'string') {
      next = { cursor: nextCursor };
    }
    return { runs: rows.map((row) => toRunHistoryRun(row, owner)), next, counters: toTriggerCounters(body?.triggerCounters) };
  } catch {
    return null;
  }
}

function toTriggerCounters(raw: unknown): TriggerCounter[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry): TriggerCounter[] => {
    if (!entry || typeof entry !== 'object') return [];
    const { triggerKey, day, covered, dropped } = entry as Record<string, unknown>;
    if (typeof triggerKey !== 'string' || typeof day !== 'string') return [];
    return [{
      triggerKey,
      day,
      covered: typeof covered === 'number' ? covered : 0,
      dropped: typeof dropped === 'number' ? dropped : 0,
    }];
  });
}

/** `first` followed by the runs of `rest` it does not already hold. */
function mergeRuns(first: AutomationRun[], rest: AutomationRun[]): AutomationRun[] {
  const seen = new Set(first.map((run) => run.id));
  return [...first, ...rest.filter((run) => !seen.has(run.id))];
}

/**
 * The runs of one source, newest first, with "load more" and a refresh while a
 * run on the first page is still running (#2023). Without a source it does
 * nothing.
 */
export function useRunHistory(source: RunHistorySource | undefined, ownerName: string) {
  const [runs, setRuns] = useState<AutomationRun[]>([]);
  const [next, setNext] = useState<Next>(null);
  const [triggerCounters, setTriggerCounters] = useState<TriggerCounter[]>([]);
  const [loading, setLoading] = useState(source !== undefined);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<'failed' | 'forbidden' | null>(null);
  // Derived, so a failed refresh cannot stop the poll on a run still shown as running.
  const running = runs.some((run) => run.status === 'running');
  // Bumped when the source changes, so a late answer for the old one is dropped.
  const generation = useRef(0);
  // Callers pass a fresh object on every render; the URL identifies the source.
  const key = source ? pageUrl(source, null) : null;
  // Read by refresh: the loaded runs, and how many pages they came from.
  const runsRef = useRef(runs);
  runsRef.current = runs;
  const pagesLoaded = useRef(1);
  const sourceRef = useRef(source);
  sourceRef.current = source;

  const reload = useCallback(async () => {
    const current = sourceRef.current;
    if (!current) return;
    const mine = ++generation.current;
    setLoading(true);
    setError(null);
    const result = await fetchPage(current, ownerName, null);
    if (mine !== generation.current) return;
    if (result && typeof result === 'object') {
      pagesLoaded.current = 1;
      setRuns(result.runs);
      setNext(result.next);
      setTriggerCounters(result.counters);
    } else {
      setError(result === 'forbidden' ? 'forbidden' : 'failed');
    }
    setLoading(false);
  }, [ownerName]);

  /**
   * Re-reads the newest page, and older loaded pages as far as needed to reach
   * every run that was still running. Keeps the other loaded runs.
   */
  const refresh = useCallback(async () => {
    const current = sourceRef.current;
    if (!current) return;
    const mine = generation.current;
    const waiting = new Set(runsRef.current.filter((run) => run.status === 'running').map((run) => run.id));
    let fresh: AutomationRun[] = [];
    let at: Next = null;
    let firstCounters: TriggerCounter[] | null = null;
    // One extra page: newer runs push older ones down.
    for (let page = 0; page <= pagesLoaded.current; page += 1) {
      const result = await fetchPage(current, ownerName, at);
      if (mine !== generation.current) return;
      if (!result || typeof result !== 'object') break;
      if (page === 0) firstCounters = result.counters;
      fresh = mergeRuns(fresh, result.runs);
      for (const run of result.runs) waiting.delete(run.id);
      at = result.next;
      if (!at || waiting.size === 0) break;
    }
    if (firstCounters) setTriggerCounters(firstCounters);
    if (fresh.length === 0) return;
    setRuns((previous) => mergeRuns(fresh, previous));
  }, [ownerName]);

  const loadMore = useCallback(async () => {
    const current = sourceRef.current;
    if (!current || !next) return;
    const mine = generation.current;
    setLoadingMore(true);
    setError(null);
    const result = await fetchPage(current, ownerName, next);
    if (mine !== generation.current) return;
    setLoadingMore(false);
    // The cursor's run aged out of retention: start again from the first page.
    if (result === 'invalid_cursor') {
      void reload();
    } else if (result && typeof result === 'object') {
      pagesLoaded.current += 1;
      setRuns((previous) => mergeRuns(previous, result.runs));
      setNext(result.next);
    } else {
      setError(result === 'forbidden' ? 'forbidden' : 'failed');
    }
  }, [next, ownerName, reload]);

  useEffect(() => {
    setRuns([]);
    setNext(null);
    setTriggerCounters([]);
    setLoadingMore(false);
    void reload();
    return () => {
      generation.current += 1;
    };
  }, [key, reload]);

  useEffect(() => {
    if (!key || !running) return;
    const timer = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(timer);
  }, [key, running, refresh]);

  return { runs, triggerCounters, loading, loadingMore, error, hasMore: next !== null, loadMore, reload, refresh };
}
