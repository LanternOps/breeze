import { useCallback, useEffect, useRef } from 'react';
import {
  confirmOverdueRun, dismissOverdueRun, NO_OVERDUE_RUN, type OverdueRunState, pressOverdueRun, stopOverdueRun,
  useOverdueRuns, watchOverdueRun,
} from './overdueRunStore';

export interface OverdueRun extends Pick<OverdueRunState, 'question' | 'unread' | 'progress' | 'result'> {
  /** Between the press and the result, except while the question is open. */
  busy: boolean;
  press: () => void;
  confirm: () => void;
  dismiss: () => void;
  stop: () => void;
}

/**
 * "Run overdue" of one organization, as `overdueRunStore` keeps it. `onScreen`:
 * the part of the page with the button and the result is. The question closes
 * when it is not, or shows another organization. A run that was confirmed goes
 * on for the organization it was about. `refresh` is called when it ends.
 */
export function useOverdueRun(refresh: () => Promise<void>, orgId: string | null, onScreen: boolean): OverdueRun {
  const state = useOverdueRuns(({ runs }) => (orgId ? runs[orgId] : undefined) ?? NO_OVERDUE_RUN);
  useEffect(() => (orgId && onScreen ? watchOverdueRun(orgId) : undefined), [orgId, onScreen]);

  const seen = useRef({ orgId, ended: state.ended });
  useEffect(() => {
    // Fewer than before: it was cleared, and there is nothing to read again for.
    const endedHere = seen.current.orgId === orgId && state.ended > seen.current.ended;
    seen.current = { orgId, ended: state.ended };
    if (endedHere) void refresh();
  }, [orgId, refresh, state.ended]);

  const { question, unread, progress, result, phase } = state;
  return {
    question, unread, progress, result,
    busy: phase !== 'idle' && phase !== 'asking',
    press: useCallback(() => { if (orgId) void pressOverdueRun(orgId); }, [orgId]),
    confirm: useCallback(() => { if (orgId) void confirmOverdueRun(orgId); }, [orgId]),
    dismiss: useCallback(() => { if (orgId) dismissOverdueRun(orgId); }, [orgId]),
    stop: useCallback(() => { if (orgId) stopOverdueRun(orgId); }, [orgId]),
  };
}
