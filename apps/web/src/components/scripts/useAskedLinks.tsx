import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { ConfirmDialog } from '../shared/ConfirmDialog';

/**
 * The links of a page with unsaved edits ask in the page before they leave it. `lib/unsavedWork.ts` has to
 * answer while the click is running and can only use the browser's box for that; it listens on `document`,
 * so a listener on `window` is heard first. Links outside `root` (the frame of the app) stay with that file.
 */
export function useAskedLinks(dirty: boolean, onLeave: (to: string) => void): {
  root: RefObject<HTMLDivElement | null>;
  /** Asks, then goes to `to`. While a question is open, it is the one that counts. */
  ask: (to: string) => void;
  dialog: ReactNode;
} {
  const root = useRef<HTMLDivElement>(null);
  const { t } = useTranslation('settings');
  const [to, setTo] = useState<string | null>(null);
  const ask = useCallback((href: string) => setTo((open) => open ?? href), []);

  useEffect(() => {
    if (!dirty) return;
    const onClick = (e: MouseEvent) => {
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const link = e.target instanceof Element ? e.target.closest('a') : null;
      if (!link?.href || !root.current?.contains(link)) return;
      if (link.hasAttribute('download') || (link.target && link.target !== '_self')) return;
      if (link.origin !== location.origin) return;
      if (link.hash && link.pathname + link.search === location.pathname + location.search) return; // a place on this page
      e.preventDefault();
      e.stopPropagation();
      ask(link.pathname + link.search + link.hash);
    };
    window.addEventListener('click', onClick, true);
    return () => window.removeEventListener('click', onClick, true);
  }, [dirty, ask]);

  const dialog = (
    <ConfirmDialog
      open={to !== null}
      onClose={() => setTo(null)}
      onConfirm={() => {
        setTo(null);
        if (to !== null) onLeave(to);
      }}
      variant="warning"
      title={t('discardChanges.title')}
      message={t('discardChanges.message')}
      confirmLabel={t('discardChanges.confirm')}
      confirmTestId="settings-discard-confirm"
      dialogTestId="settings-discard-dialog"
    />
  );
  return { root, ask, dialog };
}
