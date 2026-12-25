import { useEffect, useRef } from 'react';

/**
 * Tells the page when a card starts and stops holding unsaved edits; a card that
 * goes away holds none. The page's `onDirty()` without a value still means "an edit was made".
 */
export function useReportDirty(dirty: boolean, onDirty?: (dirty?: boolean) => void) {
  const report = useRef(onDirty);
  report.current = onDirty;
  const reported = useRef(false);
  useEffect(() => {
    if (reported.current === dirty) return;
    reported.current = dirty;
    report.current?.(dirty);
  }, [dirty]);
  useEffect(() => () => {
    if (!reported.current) return;
    reported.current = false;
    report.current?.(false);
  }, []);
}
