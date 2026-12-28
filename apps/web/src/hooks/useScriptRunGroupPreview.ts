import { useCallback, useEffect, useRef, useState } from 'react';
import type { ScriptRunGroupPreview } from '@breeze/shared';

import { i18n } from '@/lib/i18n';
import type { ActionError } from '@/lib/runAction';
import { readScriptRunGroupPreview } from '@/lib/scriptRunGroupPreview';

/** How long after the last change of the selection the server is asked. */
export const SCRIPT_RUN_GROUP_PREVIEW_DELAY_MS = 300;

export interface UseScriptRunGroupPreview {
  /** idle: no group, or not enabled. loading: also while the selection has just changed. */
  status: 'idle' | 'loading' | 'ready' | 'error';
  /** The server's answer for exactly these groups; null in every state but `ready`. */
  preview: ScriptRunGroupPreview | null;
  /** Why there is no answer; null in every state but `error`. No toast is shown. */
  error: ActionError | null;
  /** Asks again, at once. */
  retry: () => void;
}

type Settled = { key: string } & (
  | { preview: ScriptRunGroupPreview; error: null }
  | { preview: null; error: ActionError });

/**
 * What a script run on the chosen device groups takes, as the server resolves
 * it (`readScriptRunGroupPreview`), read again when the groups change. The
 * order in which they were ticked does not matter. An answer for an earlier
 * selection is dropped.
 */
export function useScriptRunGroupPreview(
  groupIds: readonly string[],
  { enabled = true }: { enabled?: boolean } = {},
): UseScriptRunGroupPreview {
  const key = enabled ? [...new Set(groupIds)].sort().join(',') : '';
  const [settled, setSettled] = useState<Settled | null>(null);
  const [attempt, setAttempt] = useState(0);
  const askNow = useRef(false);

  useEffect(() => {
    setSettled(null);
    if (!key) return;
    let dropped = false;
    const delay = askNow.current ? 0 : SCRIPT_RUN_GROUP_PREVIEW_DELAY_MS;
    askNow.current = false;
    const timer = setTimeout(() => {
      readScriptRunGroupPreview(key.split(','), { errorFallback: i18n.t('scripts:scriptExecutionModal.groups.countFailed') }).then(
        (preview) => { if (!dropped) setSettled({ key, preview, error: null }); },
        // `runAction` throws nothing but ActionError.
        (error: ActionError) => { if (!dropped) setSettled({ key, preview: null, error }); },
      );
    }, delay);
    return () => {
      dropped = true;
      clearTimeout(timer);
    };
  }, [key, attempt]);

  const retry = useCallback(() => {
    askNow.current = true;
    setSettled(null);
    setAttempt((n) => n + 1);
  }, []);

  // The answer carries its groups, so a render before the effect has run never
  // shows the number of the selection before.
  const current = key && settled?.key === key ? settled : null;
  return {
    status: !key ? 'idle' : !current ? 'loading' : current.error ? 'error' : 'ready',
    preview: current?.preview ?? null,
    error: current?.error ?? null,
    retry,
  };
}
