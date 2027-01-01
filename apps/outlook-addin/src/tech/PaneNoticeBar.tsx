/**
 * What the last action came to. It belongs to the pane, not to the form that
 * did it: the form goes when it is done. The bar stays at the top while the
 * pane scrolls, and a screen reader hears it, because the region is there
 * before the text is.
 */
import { useEffect, useRef } from 'react';
import type { PaneNotice } from './paneMemory';

export function PaneNoticeBar({ notice, onDismiss }: { notice: PaneNotice | null; onDismiss: () => void }) {
  const barRef = useRef<HTMLDivElement>(null);

  // The button that was pressed can be gone with its form; do not leave the
  // keyboard at the top of an empty document.
  useEffect(() => {
    if (notice && (document.activeElement === document.body || !document.activeElement)) {
      barRef.current?.focus();
    }
  }, [notice]);

  const error = notice?.tone === 'error';
  return (
    <div ref={barRef} tabIndex={-1} className={notice ? 'sticky top-0 z-10 outline-none' : 'sr-only'}>
      <div role="status">
        {notice && !error && (
          <div
            data-testid="tech-result"
            className="flex items-start justify-between gap-2 rounded-md border border-green-300 bg-green-50 p-2 text-xs text-green-800"
          >
            <span className="min-w-0 break-words">{notice.text}</span>
            <DismissButton onDismiss={onDismiss} />
          </div>
        )}
      </div>
      {notice && error && (
        <div
          role="alert"
          data-testid="tech-banner"
          className="flex items-start justify-between gap-2 rounded-md border border-red-300 bg-red-50 p-2 text-xs text-red-700"
        >
          <span className="min-w-0 break-words">{notice.text}</span>
          <DismissButton onDismiss={onDismiss} />
        </div>
      )}
    </div>
  );
}

function DismissButton({ onDismiss }: { onDismiss: () => void }) {
  return (
    <button type="button" onClick={onDismiss} className="font-semibold" aria-label="Dismiss">
      ×
    </button>
  );
}
