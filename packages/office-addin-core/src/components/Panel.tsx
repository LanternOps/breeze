/**
 * A list that covers the whole pane (History, Changes). It is a dialog: the
 * focus goes in and comes back to the button that opened it, Tab stays inside,
 * Escape closes. The pane puts `inert` on what lies behind it. Modelled on
 * apps/web/src/components/shared/Dialog.tsx.
 */
import { useEffect, useId, useRef, type ReactNode, type RefObject } from 'react';

const FOCUSABLE =
  'a[href],button:not([disabled]),textarea:not([disabled]),input:not([disabled]),select:not([disabled]),[tabindex]:not([tabindex="-1"])';

export function Panel({
  title,
  closeLabel,
  testId,
  closeTestId,
  onClose,
  openerRef,
  children,
}: {
  title: string;
  closeLabel: string;
  testId: string;
  closeTestId: string;
  onClose: () => void;
  /**
   * The button that opened the panel. Needed because Safari, and so Office on a
   * Mac, does not focus a button that is clicked.
   */
  openerRef?: RefObject<HTMLElement | null>;
  children: ReactNode;
}) {
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    const before = openerRef?.current ?? document.activeElement;
    closeRef.current?.focus();
    return () => {
      if (before instanceof HTMLElement) before.focus();
    };
  }, [openerRef]);

  // On the document, not on the panel: a pressed button that goes away (Undo)
  // drops the focus to the page, where the panel would hear nothing.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      // The sign-in screen lies over the pane: the keyboard is its own.
      if (panelRef.current?.closest('[inert]')) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        onCloseRef.current();
        return;
      }
      if (e.key !== 'Tab' || !panelRef.current) return;
      const nodes = [...panelRef.current.querySelectorAll<HTMLElement>(FOCUSABLE)];
      const first = nodes[0];
      const last = nodes.at(-1);
      const active = document.activeElement;
      const outside = !panelRef.current.contains(active);
      if (e.shiftKey && (outside || active === first)) {
        e.preventDefault();
        last?.focus();
      } else if (!e.shiftKey && (outside || active === last)) {
        e.preventDefault();
        first?.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, []);

  return (
    <div
      ref={panelRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      className="absolute inset-0 z-10 flex flex-col bg-white"
      data-testid={testId}
    >
      {/* pr-10: keep the close × clear of Office's pinned top-right pane button (Mac). */}
      <div className="flex items-center justify-between border-b border-gray-100 py-2 pl-3 pr-10">
        <h2 id={titleId} className="text-sm font-semibold text-gray-800">
          {title}
        </h2>
        <button
          ref={closeRef}
          type="button"
          onClick={onClose}
          className="text-sm font-semibold text-gray-500 hover:text-gray-800"
          aria-label={closeLabel}
          data-testid={closeTestId}
        >
          ×
        </button>
      </div>
      <div className="flex-1 overflow-y-auto p-3">{children}</div>
    </div>
  );
}
