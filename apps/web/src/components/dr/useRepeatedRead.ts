import { useEffect, useRef, useState } from 'react';

const INTERVAL_MS = 5000;
const MAX_FAILURES = 3;
/** A read without an answer for this long counts as failed: it would hold up the next one for good. */
const READ_LIMIT_MS = 30_000;

function withinLimit(read: Promise<boolean>): Promise<boolean> {
  let timer: number | undefined;
  const limit = new Promise<boolean>((resolve) => { timer = window.setTimeout(() => resolve(false), READ_LIMIT_MS); });
  return Promise.race([read, limit]).finally(() => window.clearTimeout(timer));
}

/**
 * Reads something again while it is under way. One read at a time: the next is
 * due five seconds after the last one ended. Nothing is read while the browser
 * tab is hidden; what was missed is read when it is back. After three failures
 * in a row it gives up, which the page has to say, until a read has worked.
 *
 * `read` answers false when it failed. `readAt` changes with every read that
 * worked, also one the person asked for.
 */
export function useRepeatedRead(active: boolean, read: () => Promise<boolean>, readAt: string | null): { gaveUp: boolean } {
  const [gaveUp, setGaveUp] = useState(false);
  /** The read that has no answer yet; one of something else does not hold this one up. */
  const inFlight = useRef<typeof read | null>(null);

  useEffect(() => {
    setGaveUp(false);
    if (!active) return undefined;
    let ended = false;
    let failures = 0;
    let timer: number | undefined;
    const schedule = () => {
      window.clearTimeout(timer);
      if (!ended && failures < MAX_FAILURES && !document.hidden) timer = window.setTimeout(() => void tick(), INTERVAL_MS);
    };
    const tick = async () => {
      window.clearTimeout(timer);
      if (inFlight.current !== read) {
        inFlight.current = read;
        try {
          failures = (await withinLimit(read())) ? 0 : failures + 1;
        } finally {
          if (inFlight.current === read) inFlight.current = null;
        }
        if (!ended && failures >= MAX_FAILURES) setGaveUp(true);
      }
      schedule();
    };
    const onVisibility = () => {
      if (document.hidden) window.clearTimeout(timer);
      else if (failures < MAX_FAILURES) void tick();
    };
    document.addEventListener('visibilitychange', onVisibility);
    schedule();
    return () => {
      ended = true;
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [active, read, readAt]);

  return { gaveUp: active && gaveUp };
}
