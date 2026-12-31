import { useEffect, useRef } from 'react';
import { useRegisterDirtyForm } from '@/lib/keyboard/useRegisterDirtyForm';
import { guardUnsavedWork, noteAddress } from '@/lib/unsavedWork';

/**
 * Asks once before unsaved edits are discarded (spec §3.6), whichever way the
 * person leaves the page. How each way is caught: `lib/unsavedWork.ts`.
 */
export function useUnsavedGuard(isDirty: boolean, confirmMessage: string): void {
  const latest = useRef({ isDirty, confirmMessage });
  latest.current = { isDirty, confirmMessage };
  // Keyboard navigation chords stand down while a form is dirty.
  useRegisterDirtyForm(isDirty);
  useEffect(noteAddress);
  useEffect(
    () => guardUnsavedWork({ dirty: () => latest.current.isDirty, question: () => latest.current.confirmMessage }),
    [],
  );
}
