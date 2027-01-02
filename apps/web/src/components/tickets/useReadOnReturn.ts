import { useRef, type RefObject } from 'react';
import { useOnWindowReturn } from '@/hooks/useOnWindowReturn';

/** What was read less than this ago is young enough for a person who only looked elsewhere. */
const YOUNG_MS = 30_000;

/**
 * Reads again when the user comes back to this window: somebody else may have
 * changed the ticket meanwhile. Nobody asked for the read, so `read` shows no
 * loading state and says nothing when it fails. The browser can say "back" twice
 * (visible, then focused): that is one read.
 *
 * Nothing is read within 30 seconds of the last read. Without `readAt` that is
 * the last one from here, or the one the part made as it opened. A part that
 * also reads at other times writes the time of each answer into `readAt`
 * (0: nothing read yet), so that those count, too.
 */
export function useReadOnReturn(read: () => Promise<unknown>, readAt?: RefObject<number>): void {
  const opened = useRef(Date.now());
  const last = readAt ?? opened;
  const reading = useRef(false);
  useOnWindowReturn(() => {
    const age = Date.now() - last.current;
    // A negative age: the clock was set back.
    if (reading.current || (age >= 0 && age < YOUNG_MS)) return;
    reading.current = true;
    void read()
      .then(() => { if (!readAt) opened.current = Date.now(); })
      .catch(() => { /* what is shown stays */ })
      .finally(() => { reading.current = false; });
  });
}
