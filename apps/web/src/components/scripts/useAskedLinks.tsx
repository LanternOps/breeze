import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { ConfirmDialog } from '../shared/ConfirmDialog';

/**
 * The links of a page with unsaved edits ask in the page before they leave it. `lib/unsavedWork.ts` has to
 * answer while the click is running and can only use the browser's box for that; it listens on `document`,
 * so a listener on `window` is heard first. Links outside `root` (the frame of the app) stay with that file.
 * Once the edits are saved there is nothing left to ask: an open question goes, and its link is followed.
 */
export function useAskedLinks(dirty: boolean, onLeave: (to: string, saved: boolean) => void): {
  root: RefObject<HTMLDivElement | null>;
  /** Asks, then goes to `to`. While a question is open, it is the one that counts. */
  ask: (to: string) => void;
  /** Ends an open question without an answer, and says where the person wanted to go. */
  take: () => string | null;
  dialog: ReactNode;
} {
  const root = useRef<HTMLDivElement>(null);
  const { t } = useTranslation('settings');
  const [to, setTo] = useState<string | null>(null);
  // The same at once: a save that ends asks for it before the next render.
  const open = useRef<string | null>(null);
  const ask = useCallback((href: string) => {
    open.current ??= href;
    setTo(open.current);
  }, []);
  const take = useCallback(() => {
    const href = open.current;
    open.current = null;
    setTo(null);
    return href;
  }, []);
  const leave = useRef(onLeave);
  leave.current = onLeave;
  const go = useCallback((saved: boolean) => {
    const href = take();
    if (href !== null) leave.current(href, saved);
  }, [take]);

  useEffect(() => { if (!dirty && to !== null) go(true); }, [dirty, to, go]);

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
      onClose={take}
      onConfirm={() => go(false)}
      variant="warning"
      title={t('discardChanges.title')}
      message={t('discardChanges.message')}
      confirmLabel={t('discardChanges.confirm')}
      confirmTestId="settings-discard-confirm"
      dialogTestId="settings-discard-dialog"
    />
  );
  return { root, ask, take, dialog };
}
