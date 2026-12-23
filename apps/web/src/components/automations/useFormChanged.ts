import { useEffect, useRef } from 'react';

/** The content of a form as text: keys sorted, and a field that is empty is the same as one that is absent. */
function contentOf(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) return v;
    const filled = Object.entries(v).filter(([, field]) => field !== undefined && field !== null && field !== '');
    return Object.fromEntries(filled.sort(([a], [b]) => (a < b ? -1 : 1)));
  });
}

/**
 * Reports whether a form differs from what it opened with, by content: an edit
 * that is taken back is no change, however the field was set. Fields also set
 * themselves while the form opens (a select takes its first option), so what
 * it opened with is only fixed at the person's first press or key. Put the
 * answer on the `<form>`.
 */
export function useFormChanged(value: unknown, onChange: ((changed: boolean) => void) | undefined): {
  onClickCapture: () => void;
  onKeyDownCapture: () => void;
  onChangeCapture: () => void;
} {
  const content = contentOf(value);
  const opened = useRef(content);
  const touched = useRef(false);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  useEffect(() => {
    if (!touched.current) opened.current = content;
    onChangeRef.current?.(content !== opened.current);
  }, [content]);
  useEffect(() => () => onChangeRef.current?.(false), []);

  const touch = () => { touched.current = true; };
  return { onClickCapture: touch, onKeyDownCapture: touch, onChangeCapture: touch };
}
