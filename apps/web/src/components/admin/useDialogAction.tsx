import { useCallback, useEffect, useRef, useState } from 'react';
import { ActionError, type RunActionOptions } from '../../lib/runAction';
import { scrollWithinNearest } from '../../lib/scrollWithin';
import { showToast } from '../shared/Toast';

export type DialogActionResult<T> = { ok: true; data: T } | { ok: false; status: number };

/** Hand these on to `runAction`: a refusal is then shown in the window, not in a toast beside it. */
export type DialogActionOptions = Pick<RunActionOptions<never>, 'suppressErrorToast'>;

/**
 * The request behind an open window. While it runs the window is `busy`; when it
 * fails, `error` says why and the window stays. Once the page that asked is gone
 * nobody sees the window, so the failure is a toast.
 */
export function useDialogAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const shown = useRef(true);
  useEffect(() => {
    shown.current = true;
    return () => {
      shown.current = false;
    };
  }, []);

  const run = useCallback(async <T,>(fallback: string, action: (options: DialogActionOptions) => Promise<T>): Promise<DialogActionResult<T>> => {
    setBusy(true);
    setError(null);
    try {
      return { ok: true, data: await action({ suppressErrorToast: () => shown.current }) };
    } catch (err) {
      const status = err instanceof ActionError ? err.status : 0;
      // 401: the session ended, and the sign-in page is on its way.
      if (status !== 401) {
        if (shown.current) setError(err instanceof ActionError ? err.message : fallback);
        else if (!(err instanceof ActionError)) showToast({ type: 'error', message: fallback });
      }
      return { ok: false, status };
    } finally {
      setBusy(false);
    }
  }, []);

  return { busy, error, run, clearError: useCallback(() => setError(null), []) };
}

/** Why the request of this window failed. On a low screen the text of a window scrolls: the message comes into view. */
export function DialogError({ message }: { message: string | null }) {
  const ref = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (message && ref.current) scrollWithinNearest(ref.current, { block: 'center' });
  }, [message]);
  if (!message) return null;
  return (
    <p ref={ref} role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive-ink [overflow-wrap:anywhere]">
      {message}
    </p>
  );
}
