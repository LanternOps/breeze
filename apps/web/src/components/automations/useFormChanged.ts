import { useEffect, useRef } from 'react';

/** The content of a value: keys sorted, and what is empty is the same as what is absent. */
function filled(value: unknown): unknown {
  if (value === null || value === '') return undefined;
  if (Array.isArray(value)) return value.length > 0 ? value.map((item) => filled(item) ?? null) : undefined;
  if (typeof value !== 'object') return value;
  const fields = Object.entries(value).map(([key, field]) => [key, filled(field)] as const).filter(([, field]) => field !== undefined);
  return fields.length > 0 ? Object.fromEntries(fields.sort(([a], [b]) => (a < b ? -1 : 1))) : undefined;
}
const contentOf = (value: unknown): string => JSON.stringify(filled(value)) ?? '';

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
