import { createContext, useCallback, useContext, useEffect, useId, useState, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { scrollWithinNearest } from '@/lib/scrollWithin';
import { useUnsavedGuard } from '../../settings/partnerSettings/useUnsavedGuard';
import { UnsavedFormsContext, useUnsavedForm as useUnsavedCard } from '../../settings/unsavedForms';

/** A field whose value the server refused, or that was not sent because of what stands in it. */
export interface RefusedField {
  /** The label that stands at the field. */
  name: string;
  /** The `id` of the element to show. */
  fieldId: string;
}
const ReportContext = createContext<((id: string, field: RefusedField | null) => void) | null>(null);
/** The refused field that the person was sent to; a new object each time. */
const ShownContext = createContext<RefusedField | null>(null);

/**
 * Tells the page of the draft that this part holds work (`dirty`), and whether that is
 * because it was REFUSED. Work is asked about when the page is left. A refused field holds
 * Send and Issue as well: the document still has the old value.
 */
export function useUnsavedForm(dirty: boolean, refused: RefusedField | false | null | undefined = null): void {
  useUnsavedCard(dirty);
  const report = useContext(ReportContext);
  const id = useId();
  const { name, fieldId } = (dirty && refused) || { name: null, fieldId: null };
  useEffect(() => {
    report?.(id, name === null ? null : { name, fieldId });
  }, [report, id, name, fieldId]);
  useEffect(() => () => report?.(id, null), [report, id]);
}

/** Opens a folded part when the person is sent to a refused field inside it. */
export function useShownField(open: (fieldId: string) => void): void {
  const shown = useContext(ShownContext);
  useEffect(() => {
    if (shown) open(shown.fieldId);
    // Once for each time that somebody is sent there, not for each render of the part.
  }, [shown]);
}

// A tab or a folded part that holds the field opens with the next render or two.
const FRAMES_TO_OPEN = 10;
const TAKES_FOCUS = 'input, textarea, select, [contenteditable="true"], button:not([role="toolbar"] *)';
function bringIntoView(fieldId: string, frames = FRAMES_TO_OPEN): void {
  const part = document.getElementById(fieldId);
  if (part && !part.closest('[inert], [hidden], .hidden')) {
    // Of a form or a rich text the part that takes the focus.
    const field = part.matches(TAKES_FOCUS) ? part : part.querySelector<HTMLElement>(TAKES_FOCUS) ?? part;
    scrollWithinNearest(field, { block: 'center', behavior: 'smooth' });
    field.focus({ preventScroll: true });
  }
  else if (frames > 0) requestAnimationFrame(() => bringIntoView(fieldId, frames - 1));
}

export interface DraftState {
  /** The document was sent, issued, accepted or deleted by a button of the page, so nothing
   *  on it can be saved any more. Rendered before the call returns, because the navigation
   *  that follows a deletion asks at once. */
  documentDone: () => void;
  /** The field that holds Send and Issue, or null. */
  refused: RefusedField | null;
  /** Brings that field into view, with the focus: leaving it again sends it again. */
  showRefused: () => void;
}

/**
 * The page of a draft, and the one place that knows what on it is not saved. The title,
 * each section, each line and each form say so with `useUnsavedForm`.
 */
export function UnsavedDraft({ question, children }: { question: string; children: (draft: DraftState) => ReactNode }) {
  const [dirty, setDirty] = useState<readonly string[]>([]);
  const [fields, setFields] = useState<readonly (RefusedField & { id: string })[]>([]);
  const [shown, setShown] = useState<RefusedField | null>(null);
  const [done, setDone] = useState(false);
  const register = useCallback((id: string, isDirty: boolean) => {
    setDirty((current) => {
      if (current.includes(id) === isDirty) return current;
      return isDirty ? [...current, id] : current.filter((other) => other !== id);
    });
  }, []);
  const report = useCallback((id: string, field: RefusedField | null) => {
    setFields((current) => {
      if (!field) return current.some((f) => f.id === id) ? current.filter((f) => f.id !== id) : current;
      const entry = { id, ...field };
      return current.some((f) => f.id === id) ? current.map((f) => (f.id === id ? entry : f)) : [...current, entry];
    });
  }, []);
  useUnsavedGuard(dirty.length > 0 && !done, question);
  const documentDone = useCallback(() => flushSync(() => setDone(true)), []);
  const refused = (!done && fields[0]) || null;
  const showRefused = () => {
    if (!refused) return;
    setShown({ name: refused.name, fieldId: refused.fieldId });
    requestAnimationFrame(() => bringIntoView(refused.fieldId));
  };
  return (
    <UnsavedFormsContext.Provider value={register}>
      <ReportContext.Provider value={report}>
        <ShownContext.Provider value={shown}>{children({ documentDone, refused, showRefused })}</ShownContext.Provider>
      </ReportContext.Provider>
    </UnsavedFormsContext.Provider>
  );
}

/** Whether any of these holds text. An empty rich text is tags around nothing. */
export const hasText = (...values: (string | null | undefined)[]): boolean =>
  values.some((value) => !!value && value.split(/<[^>]*>|&nbsp;/).some((part) => part.trim() !== ''));

/** Whether a number field of a new line holds another number than the one that it starts with. */
export const isTyped = (value: string, start: number): boolean => value.trim() !== '' && Number(value) !== start;
