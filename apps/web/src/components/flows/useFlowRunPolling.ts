import { useCallback, useEffect, useRef, useState } from 'react';
import { isTerminalFlowRunStatus } from '@breeze/shared';
import type { FlowRunDetailDto } from '@breeze/shared';
import { loadErrorFromThrown, type LoadError } from '../shared/states';
import { getFlowRun } from './api';

const FAST_MS = 3_000;
const SLOW_MS = 15_000;
const BACKOFF_AFTER_MS = 5 * 60_000;
const MAX_CONSECUTIVE_FAILURES = 3;

export interface FlowRunPolling {
  /** Null until it is read, and after a refusal. */
  run: FlowRunDetailDto | null;
  /** True until the first response (or failure) arrives, and while Retry reads the run again. */
  loading: boolean;
  /** Why the last read failed; null once one has answered. */
  loadError: LoadError | null;
  /** Three consecutive failures: polling has stopped and the page must say so. */
  paused: boolean;
  /** Epoch ms of the last successful response. */
  lastUpdated: number | null;
  /** Resume after the paused state. */
  retry: () => void;
  /** Fetch now (e.g. after Cancel). Not after a refusal. */
  refetch: () => void;
}

/**
 * Polls the body-less run detail. One request at a time (the next poll is
 * scheduled after the previous settles), stops at a terminal status, idles
 * while the tab is hidden, backs off after five minutes, and stops with an
 * explicit paused state after three consecutive failures. A 403 or a 404 is an
 * answer about the run: it throws the run away and ends the updates until Retry.
 */
export function useFlowRunPolling(runId: string, enabled = true): FlowRunPolling {
  const [run, setRun] = useState<FlowRunDetailDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<LoadError | null>(null);
  const [paused, setPaused] = useState(false);
  const [lastUpdated, setLastUpdated] = useState<number | null>(null);
  const controls = useRef<{ retry: () => void; refetch: () => void }>({ retry: () => {}, refetch: () => {} });

  useEffect(() => {
    if (!enabled) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let inFlight = false;
    let again = false;
    let terminal = false;
    let stopped = false; // paused after repeated failures
    let refused = false; // 403 or 404: only Retry reads again
    let failures = 0;
    const startedAt = Date.now();

    const clear = () => {
      if (timer !== null) clearTimeout(timer);
      timer = null;
    };
    const schedule = () => {
      clear();
      if (disposed || terminal || stopped || refused || document.hidden) return;
      const delay = Date.now() - startedAt > BACKOFF_AFTER_MS ? SLOW_MS : FAST_MS;
      timer = setTimeout(() => { void tick(); }, delay);
    };

    const tick = async () => {
      clear();
      if (disposed || inFlight) {
        if (inFlight) again = true;
        return;
      }
      inFlight = true;
      try {
        const next = await getFlowRun(runId);
        if (disposed) return;
        failures = 0;
        setRun(next);
        setLoadError(null);
        setLastUpdated(Date.now());
        setPaused(false);
        terminal = isTerminalFlowRunStatus(next.status);
      } catch (err) {
        if (disposed) return;
        failures += 1;
        const failure = loadErrorFromThrown(err);
        setLoadError(failure);
        if (failure?.kind === 'forbidden' || failure?.kind === 'notFound') {
          refused = true;
          again = false;
          setRun(null);
        } else if (failures >= MAX_CONSECUTIVE_FAILURES) {
          stopped = true;
          setPaused(true);
        }
      } finally {
        inFlight = false;
        if (!disposed) setLoading(false);
      }
      if (disposed) return;
      if (again) {
        again = false;
        void tick();
        return;
      }
      schedule();
    };

    const onVisibility = () => {
      if (document.hidden) {
        clear();
      } else if (!inFlight && !terminal && !stopped && !refused) {
        void tick();
      }
    };

    controls.current = {
      retry: () => {
        failures = 0;
        stopped = false;
        refused = false;
        setPaused(false);
        setLoading(true);
        void tick();
      },
      refetch: () => {
        if (refused) return;
        terminal = false;
        void tick();
      },
    };

    document.addEventListener('visibilitychange', onVisibility);
    if (!document.hidden) void tick();
    return () => {
      disposed = true;
      clear();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [runId, enabled]);

  const retry = useCallback(() => controls.current.retry(), []);
  const refetch = useCallback(() => controls.current.refetch(), []);
  return { run, loading, loadError, paused, lastUpdated, retry, refetch };
}
