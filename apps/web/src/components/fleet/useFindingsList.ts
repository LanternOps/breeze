import { useCallback, useEffect, useRef, useState } from 'react';
import { ActionError } from '@/lib/runAction';
import { navigateTo } from '@/lib/navigation';
import { listFindings, type FleetFinding, type FleetFindingFilters, type FleetFindingListResult, type FleetFindingStatus } from '@/services/fleetFindings';
import { requestTurn } from './findingRequests';
import { loadErrorFromThrown, type LoadError } from '../shared/states/loadError';

const PAGE_SIZE = 50;
/** The most findings GET /fleet/findings gives at once. */
const MAX_LIMIT = 100;

export interface FindingsListArgs {
  /** What the list is of: the filter and the organization. Rows of another view are never shown. */
  view: string;
  /** The request for `view`; read again only when `view` changes. */
  query: FleetFindingFilters & { statuses: FleetFindingStatus[] };
  /** False until the filter and the organization are known, and while the filter is held. */
  canRead: boolean;
}

export interface FindingsListState {
  /** The rows of `view`, or null when they are not on hand. */
  rows: FleetFinding[] | null;
  total: number;
  /** Why the last read of `view` failed. With `rows`, they may be old. */
  error: LoadError | null;
  /** The list is being read from the top. */
  reading: boolean;
  loadingMore: boolean;
  loadMoreError: LoadError | null;
  /** Reads again from the top, as many findings as are loaded. */
  reload(): void;
  loadMore(): void;
  /**
   * Findings a request has changed: each is replaced, or leaves the list when
   * its status is not one the list shows. `reread` also asks the server again.
   */
  applyChanges(updated: readonly FleetFinding[], opts?: { reread?: boolean }): void;
}

const NOTHING: FleetFindingListResult = { findings: [], total: 0 };

interface Loaded extends FleetFindingListResult { view: string }

async function requestList(query: FleetFindingFilters, offset: number, limit: number): Promise<FleetFindingListResult> {
  const answer = await listFindings({ ...query, limit, offset });
  // Never "clean" for an answer without a list.
  if (!Array.isArray(answer?.findings)) throw new Error('fleet findings: malformed answer');
  return answer;
}

/** The first `count` findings, in as many requests as that takes; the rest is not sent once nobody waits for it. */
async function requestFromTop(query: FleetFindingFilters, count: number, isCurrent: () => boolean): Promise<FleetFindingListResult> {
  const offsets = Array.from({ length: Math.ceil(count / MAX_LIMIT) }, (_, i) => i * MAX_LIMIT);
  let failed = false;
  const answers = await Promise.all(offsets.map(async (offset) => {
    const release = await requestTurn('read');
    try {
      // The caller drops this answer: it asks the same question.
      if (failed || !isCurrent()) return NOTHING;
      return await requestList(query, offset, Math.min(MAX_LIMIT, count - offset));
    } catch (err) {
      failed = true;
      throw err;
    } finally {
      release();
    }
  }));
  const byId = new Map(answers.flatMap((a) => a.findings).map((f) => [f.id, f]));
  return { findings: [...byId.values()], total: answers[0]!.total };
}

/**
 * The findings list, read from the server a page at a time. Every read takes a
 * number, and only the answer to the last one counts: an older answer never
 * replaces a newer one, whichever of them was a first page and which a next.
 */
export function useFindingsList({ view, query, canRead }: FindingsListArgs): FindingsListState {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [failure, setFailure] = useState<{ view: string; error: LoadError } | null>(null);
  const [moreFailure, setMoreFailure] = useState<{ view: string; error: LoadError } | null>(null);
  const [reading, setReading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const requestSeq = useRef(0);
  /** How many findings of which view the person has asked for. */
  const wanted = useRef({ view, count: PAGE_SIZE });
  const readingNow = useRef(false);

  /** What a failed read means for the page; an ended session goes to the login page. */
  const failed = useCallback((err: unknown, set: (error: LoadError) => void) => {
    const error = loadErrorFromThrown(err);
    if (error) set(error);
    else if (err instanceof ActionError && err.status === 401) void navigateTo('/login', { replace: true });
  }, []);

  const read = useCallback(async () => {
    const seq = ++requestSeq.current;
    readingNow.current = canRead;
    setReading(canRead);
    setLoadingMore(false);
    setFailure(null);
    setMoreFailure(null);
    if (!canRead) return;
    if (wanted.current.view !== view) wanted.current = { view, count: PAGE_SIZE };
    try {
      const answer = await requestFromTop(query, wanted.current.count, () => seq === requestSeq.current);
      if (seq !== requestSeq.current) return;
      setLoaded({ view, ...answer });
    } catch (err) {
      if (seq !== requestSeq.current) return;
      failed(err, (error) => {
        setFailure({ view, error });
        // Rows a person may no longer read do not stay under a notice.
        if (error.kind === 'forbidden') setLoaded(null);
      });
    } finally {
      if (seq === requestSeq.current) {
        readingNow.current = false;
        setReading(false);
      }
    }
    // `view` names everything `query` holds.
  }, [view, canRead, failed]);

  useEffect(() => {
    void read();
    // An answer still on its way is of a list that is no longer asked for.
    return () => { requestSeq.current += 1; };
  }, [read]);

  const shown = loaded?.view === view ? loaded : null;

  const loadMore = async () => {
    if (!shown || !canRead || reading || loadingMore) return;
    const seq = ++requestSeq.current;
    const have = new Set(shown.findings.map((f) => f.id));
    wanted.current = { view, count: have.size + PAGE_SIZE };
    setLoadingMore(true);
    setMoreFailure(null);
    try {
      const page = await requestList(query, have.size, PAGE_SIZE);
      if (seq !== requestSeq.current) return;
      // The list moved under the offset: this page may repeat findings and skip others.
      if (page.total !== shown.total || page.findings.some((f) => have.has(f.id))) {
        void read();
        return;
      }
      setLoaded((prev) => (prev?.view === view ? { ...prev, findings: [...prev.findings, ...page.findings] } : prev));
    } catch (err) {
      if (seq !== requestSeq.current) return;
      wanted.current = { view, count: Math.max(PAGE_SIZE, have.size) };
      failed(err, (error) => {
        if (error.kind !== 'forbidden') return setMoreFailure({ view, error });
        setFailure({ view, error });
        setLoaded(null);
      });
    } finally {
      if (seq === requestSeq.current) setLoadingMore(false);
    }
  };

  // A request that changes findings may end after the filter was changed: what
  // it did belongs to the list that is on screen then.
  const latest = useRef({ view, statuses: query.statuses, shown, read });
  latest.current = { view, statuses: query.statuses, shown, read };
  const applyChanges = useCallback((updated: readonly FleetFinding[], { reread = false }: { reread?: boolean } = {}) => {
    const now = latest.current;
    const changes = new Map(updated.map((f) => [f.id, f]));
    const stays = (f: FleetFinding) => now.statuses.includes(f.status);
    const onHand = new Set(now.shown?.findings.map((f) => f.id));
    setLoaded((prev) => {
      if (prev?.view !== now.view) return prev;
      const findings = prev.findings.flatMap((f) => {
        const change = changes.get(f.id);
        if (!change) return [f];
        return stays(change) ? [{ ...f, ...change }] : [];
      });
      return { ...prev, findings, total: prev.total - (prev.findings.length - findings.length) };
    });
    // Read again when the list has other rows now, or when an answer from before the change is on its way.
    if (reread || readingNow.current || updated.some((f) => !stays(f) || !onHand.has(f.id))) void now.read();
  }, []);

  return {
    rows: shown?.findings ?? null,
    total: shown?.total ?? 0,
    error: failure?.view === view ? failure.error : null,
    reading,
    loadingMore,
    loadMoreError: moreFailure?.view === view ? moreFailure.error : null,
    reload: () => void read(),
    loadMore: () => void loadMore(),
    applyChanges,
  };
}
