/**
 * A short list that scrolls inside the removal dialog. Overlay scrollbars draw
 * nothing until the list is scrolled, so while entries are cut off below, the
 * last visible one fades out (#14796).
 */
import { useCallback, useLayoutEffect, useRef, useState, type ReactNode } from 'react';

export function ScrollCueList({ children, testId }: { children: ReactNode; testId: string }) {
  const ref = useRef<HTMLUListElement>(null);
  const [cut, setCut] = useState(false);
  const measure = useCallback(() => {
    const el = ref.current;
    if (el) setCut(el.scrollHeight - el.clientHeight - el.scrollTop > 1);
  }, []);
  // Every render: the entries change with the preview, and the measure settles at once.
  useLayoutEffect(measure);
  return (
    <div className="relative mt-1">
      <ul ref={ref} onScroll={measure} data-testid={testId} className="max-h-32 space-y-0.5 overflow-y-auto">
        {children}
      </ul>
      {cut && (
        <div
          aria-hidden="true"
          data-testid={`${testId}-fade`}
          className="pointer-events-none absolute inset-x-0 bottom-0 h-8 bg-linear-to-t from-card to-transparent"
        />
      )}
    </div>
  );
}
