import { useCallback, useEffect, useRef } from 'react';
import { useRegisterDirtyForm } from '@/lib/keyboard/useRegisterDirtyForm';
import { guardUnsavedWork, noteAddress } from '@/lib/unsavedWork';

/**
 * Asks once before unsaved edits are discarded (spec §3.6), whichever way the
 * person leaves the page. How each way is caught: `lib/unsavedWork.ts`.
 *
 * The returned function says that the edits were saved or given up. It holds at
 * once, before the next render, and until `isDirty` has been false: the next
 * edits are asked about again.
 */
export function useUnsavedGuard(isDirty: boolean, confirmMessage: string): () => void {
  const released = useRef(false);
  if (!isDirty) released.current = false;
  const latest = useRef({ isDirty, confirmMessage });
  latest.current = { isDirty, confirmMessage };
  // Keyboard navigation chords stand down while a form is dirty.
  useRegisterDirtyForm(isDirty);
  useEffect(noteAddress);
  useEffect(
    () => guardUnsavedWork({ dirty: () => latest.current.isDirty && !released.current, question: () => latest.current.confirmMessage }),
    [],
  );
  return useCallback(() => { released.current = true; }, []);
}
