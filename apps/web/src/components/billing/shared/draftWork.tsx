import { useCallback, useState, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { useUnsavedGuard } from '../../settings/partnerSettings/useUnsavedGuard';
import { UnsavedFormsContext } from '../../settings/unsavedForms';

export { useUnsavedForm } from '../../settings/unsavedForms';

/**
 * The page of a draft, and the one question before an edit on it that was not saved is
 * lost. The title, each section, each line and each form say with `useUnsavedForm`
 * whether they hold any.
 *
 * `documentDone`: the document was sent, issued, accepted or deleted by a button of the
 * page, so nothing on it can be saved any more. It is rendered before the call returns,
 * because the navigation that follows a deletion asks at once.
 */
export function UnsavedDraft({ question, children }: { question: string; children: (documentDone: () => void) => ReactNode }) {
  const [dirty, setDirty] = useState<readonly string[]>([]);
  const [done, setDone] = useState(false);
  const register = useCallback((id: string, isDirty: boolean) => {
    setDirty((current) => {
      if (current.includes(id) === isDirty) return current;
      return isDirty ? [...current, id] : current.filter((other) => other !== id);
    });
  }, []);
  useUnsavedGuard(dirty.length > 0 && !done, question);
  const documentDone = useCallback(() => flushSync(() => setDone(true)), []);
  return <UnsavedFormsContext.Provider value={register}>{children(documentDone)}</UnsavedFormsContext.Provider>;
}

/** Whether any of these holds text. An empty rich text is tags around nothing. */
export const hasText = (...values: (string | null | undefined)[]): boolean =>
  values.some((value) => !!value && value.replace(/<[^>]*>|&nbsp;/g, '').trim() !== '');

/** Whether a number field of a new line holds another number than the one that it starts with. */
export const isTyped = (value: string, start: number): boolean => value.trim() !== '' && Number(value) !== start;
