import { useEffect, useRef } from 'react';
import { useOnWindowReturn } from '@/hooks/useOnWindowReturn';

/**
 * While `failed`, the read that could not be made is made again as soon as the
 * browser is online, and when the person comes back to the window. One at a time:
 * the browser can say both at once.
 */
export function useReadAgain(failed: boolean, read: () => unknown): void {
  const latest = useRef({ failed, read });
  latest.current = { failed, read };
  const reading = useRef(false);
  const again = async () => {
    if (!latest.current.failed || reading.current) return;
    reading.current = true;
    try { await latest.current.read(); } catch { /* it stays failed */ } finally { reading.current = false; }
  };
  const run = useRef(again);
  run.current = again;
  useEffect(() => {
    const onOnline = () => void run.current();
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
  }, []);
  useOnWindowReturn(() => void run.current());
}
