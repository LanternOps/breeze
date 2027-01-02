import { useEffect, useReducer, useRef } from 'react';

export interface QuietPollOptions {
  /** Whether something on screen can still change by itself. */
  active: boolean;
  /** A read is on its way: the wait for the next one starts when it has ended, also when it failed. */
  busy: boolean;
  everyMs: number;
  read(): void;
}

/**
 * Reads again while something is still going on: one read at a time, and none
 * while the browser tab is hidden. One that fell due meanwhile is made when the
 * person comes back.
 */
export function useQuietPoll({ active, busy, everyMs, read }: QuietPollOptions): void {
  const latest = useRef(read);
  latest.current = read;
  // A read that was not made (the list was just reading something else) must not end the waiting.
  const [turn, nextTurn] = useReducer((n: number) => n + 1, 0);

  useEffect(() => {
    if (!active || busy) return undefined;
    let due = false;
    const readNow = () => {
      due = true;
      if (document.visibilityState !== 'visible') return;
      due = false;
      nextTurn();
      latest.current();
    };
    const timer = setTimeout(readNow, everyMs);
    const onVisibility = () => { if (due) readNow(); };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [active, busy, everyMs, turn]);
}
