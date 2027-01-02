import { useRef } from 'react';
import { useOnWindowReturn } from '@/hooks/useOnWindowReturn';

/**
 * Reads again when the user comes back to this window: somebody else may have
 * changed the ticket meanwhile. Nobody asked for the read, so `read` shows no
 * loading state and says nothing when it fails. The browser can say "back" twice
 * (visible, then focused): that is one read.
 */
export function useReadOnReturn(read: () => Promise<unknown>): void {
  const reading = useRef(false);
  useOnWindowReturn(() => {
    if (reading.current) return;
    reading.current = true;
    void read().catch(() => { /* what is shown stays */ }).finally(() => { reading.current = false; });
  });
}
