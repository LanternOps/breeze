import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { useDiscardGuard } from '../settings/useDiscardGuard';

/**
 * The links of a page with unsaved edits ask in the page before they leave it. `lib/unsavedWork.ts` has to
 * answer while the click is running and can only use the browser's box for that; it listens on `document`,
 * so a listener on `window` is heard first. Links outside `root` (the frame of the app) stay with that file.
 */
export function useAskedLinks(dirty: boolean, onLeave: (to: string) => void): {
  root: RefObject<HTMLDivElement | null>;
  /** Asks, then goes to `to`. */
  ask: (to: string) => void;
  dialog: ReactNode;
} {
  const root = useRef<HTMLDivElement>(null);
  const [to, setTo] = useState('');
  const { requestClose, discardDialog } = useDiscardGuard({ dirty, onClose: () => onLeave(to) });
  const ask = (href: string) => { setTo(href); requestClose(); };
  const askRef = useRef(ask);
  askRef.current = ask;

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
      askRef.current(link.pathname + link.search + link.hash);
    };
    window.addEventListener('click', onClick, true);
    return () => window.removeEventListener('click', onClick, true);
  }, [dirty]);

  return { root, ask, dialog: discardDialog };
}
