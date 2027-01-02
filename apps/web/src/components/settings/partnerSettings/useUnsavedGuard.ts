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
 *
 * A function for `isDirty` is read when the person leaves: for input that changes
 * without a render of its owner. `isSending` is read then too: see `UnsavedWork.sending`.
 */
export function useUnsavedGuard(isDirty: boolean | (() => boolean), confirmMessage: string, isSending?: () => boolean): () => void {
  const released = useRef(false);
  if (isDirty === false) released.current = false;
  const latest = useRef({ isDirty, confirmMessage, isSending });
  latest.current = { isDirty, confirmMessage, isSending };
  // Keyboard navigation chords stand down while a form is dirty.
  useRegisterDirtyForm(isDirty === true);
  useEffect(noteAddress);
  useEffect(
    () => guardUnsavedWork({
      dirty: () => {
        const { isDirty: now } = latest.current;
        return !released.current && (typeof now === 'function' ? now() : now);
      },
      question: () => latest.current.confirmMessage,
      sending: () => latest.current.isSending?.() ?? false,
    }),
    [],
  );
  return useCallback(() => { released.current = true; }, []);
}
