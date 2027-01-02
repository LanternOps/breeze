import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

/** `checking`: the page reads what is stored. `failed`: that read got no answer either. */
export type LostAnswerState = 'checking' | 'failed' | null;

/**
 * After a write without an answer only a read can tell what happened. The read
 * is repeated until it has an answer: when the browser is online again, when
 * the window comes back, or on Retry. Until then the button that wrote waits.
 */
export function useLostAnswer() {
  const [state, setState] = useState<LostAnswerState>(null);
  const wake = useRef<(() => void) | null>(null);
  const left = useRef(false);

  useEffect(() => {
    left.current = false;
    return () => {
      left.current = true;
      wake.current?.();
    };
  }, []);

  const retry = useCallback(() => wake.current?.(), []);

  useEffect(() => {
    if (state !== 'failed') return;
    const onVisible = () => {
      if (document.visibilityState === 'visible') retry();
    };
    window.addEventListener('online', retry);
    window.addEventListener('focus', retry);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.removeEventListener('online', retry);
      window.removeEventListener('focus', retry);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [state, retry]);

  /**
   * `read` rejects while there is no answer. Null: the person left before there
   * was one. `afterFailure`: a check has just failed, so this one waits first.
   */
  const readUntilKnown = useCallback(async <T,>(read: () => Promise<T>, { afterFailure = false } = {}): Promise<T | null> => {
    try {
      for (let wait = afterFailure; ; wait = false) {
        if (!wait) {
          setState('checking');
          try {
            return await read();
          } catch (err) {
            console.warn('[configuration policies] the check after a lost answer failed', err);
          }
        }
        if (left.current) return null;
        const woken = new Promise<void>((resolve) => {
          wake.current = resolve;
        });
        setState('failed');
        await woken;
        wake.current = null;
        if (left.current) return null;
      }
    } finally {
      setState(null);
    }
  }, []);

  return useMemo(() => ({ state, retry, readUntilKnown }), [state, retry, readUntilKnown]);
}

export type LostAnswer = ReturnType<typeof useLostAnswer>;
