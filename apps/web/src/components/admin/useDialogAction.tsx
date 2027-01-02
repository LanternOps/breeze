import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ActionError, type RunActionOptions } from '../../lib/runAction';
import { scrollWithinNearest } from '../../lib/scrollWithin';
import { STATE_BUTTON } from '../shared/states/stateButton';
import { showToast } from '../shared/Toast';
import { needsSecondFactor, signInAgain } from './secondFactorNeeded';

/** Refused: with the status (0 when no answer came), and the code and the body of the server's answer when it sent them. */
export type DialogActionResult<T> = { ok: true; data: T } | { ok: false; status: number; code?: string; body?: unknown };

/** Hand these on to `runAction`: a refusal is then shown in the window, not in a toast beside it. */
export type DialogActionOptions = Pick<RunActionOptions<never>, 'suppressErrorToast'>;

/**
 * The request behind an open window. While it runs the window is `busy`; when it
 * fails, `error` says why and the window stays. Once the page that asked is gone
 * nobody sees the window, so the failure is a toast.
 */
export function useDialogAction() {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<{ message: string; code?: string } | null>(null);
  const shown = useRef(true);
  useEffect(() => {
    shown.current = true;
    return () => {
      shown.current = false;
    };
  }, []);

  const run = useCallback(async <T,>(fallback: string, action: (options: DialogActionOptions) => Promise<T>): Promise<DialogActionResult<T>> => {
    setBusy(true);
    setFailure(null);
    try {
      return { ok: true, data: await action({ suppressErrorToast: () => shown.current }) };
    } catch (err) {
      const { status, code, body } = err instanceof ActionError ? err : { status: 0, code: undefined, body: undefined };
      // 401: the session ended, and the sign-in page is on its way.
      if (status !== 401) {
        if (shown.current) setFailure({ message: err instanceof ActionError ? err.message : fallback, code });
        else if (!(err instanceof ActionError)) showToast({ type: 'error', message: fallback });
      }
      return { ok: false, status, code, body };
    } finally {
      setBusy(false);
    }
  }, []);

  return {
    busy,
    error: failure?.message ?? null,
    /** For `DialogError`, beside `error`. */
    errorCode: failure?.code,
    run,
    clearError: useCallback(() => setFailure(null), []),
  };
}

function SignInAgain() {
  const { t } = useTranslation('admin');
  const go = signInAgain();
  return go && <button type="button" onClick={go} className={`${STATE_BUTTON} mt-2`}>{t('admin.signInAgain')}</button>;
}

/**
 * Why the request of this window failed. On a low screen the text of a window scrolls: the message comes into view.
 * With the `code` of the server, a missing second factor gets a button to the sign-in page and back.
 */
export function DialogError({ message, code }: { message: string | null; code?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (message && ref.current) scrollWithinNearest(ref.current, { block: 'center' });
  }, [message]);
  if (!message) return null;
  return (
    <div ref={ref} role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive-ink [overflow-wrap:anywhere]">
      <p>{message}</p>
      {needsSecondFactor(403, code) && <SignInAgain />}
    </div>
  );
}
