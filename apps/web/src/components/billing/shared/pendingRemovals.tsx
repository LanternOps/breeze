import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '../../../lib/i18n';

/** Sends every removal that waits for Undo, and answers when all are answered: false = one was refused. */
export type SendRemovals = () => Promise<boolean>;
/** The draft is gone: what waited for Undo is dropped, with its message, and never sent. */
export type DropRemovals = () => void;

/**
 * The server makes the PDF, and it still has a line whose removal waits for Undo.
 * The removals go first; when one is refused (its error is on the page), nothing is fetched.
 */
export function useAfterRemovals(download: () => Promise<void>, sendRemovals?: SendRemovals) {
  const [busy, setBusy] = useState(false);
  const run = useCallback(async () => {
    if (busy) return;
    setBusy(true);
    try {
      if (sendRemovals && !(await sendRemovals())) return;
      await download();
    } finally {
      setBusy(false);
    }
  }, [busy, download, sendRemovals]);
  return { run, busy };
}

/** Above the customer's document while it still shows something that was removed in the editor. */
export function RemovalsNotShown({ waiting, onShowWithout }: { waiting: boolean; onShowWithout: () => Promise<unknown> }) {
  const { t } = useTranslation('billing');
  const [busy, setBusy] = useState(false);
  const region = useRef<HTMLDivElement>(null);
  const pressed = useRef(false);
  // The button goes with the sentence: the focus stays above the document.
  useEffect(() => {
    if (waiting || !pressed.current) return;
    pressed.current = false;
    const at = document.activeElement;
    if (!at || at === document.body) region.current?.focus();
  }, [waiting]);
  const press = async () => {
    if (busy) return;
    pressed.current = true;
    setBusy(true);
    try { await onShowWithout(); } finally { setBusy(false); }
  };
  return (
    <div ref={region} role="status" tabIndex={-1} className="focus:outline-hidden">
      {waiting && (
        <p
          className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-warning-ink"
          data-testid="preview-removal-waiting"
        >
          <span>{t('draftRemovals.stillShown')}</span>
          <button
            type="button"
            onClick={() => void press()}
            // Not `disabled`, which would drop the focus.
            aria-disabled={busy || undefined}
            className="font-medium underline hover:no-underline aria-disabled:opacity-50"
            data-testid="preview-show-without"
          >
            {t('draftRemovals.showWithout')}
          </button>
        </p>
      )}
    </div>
  );
}
