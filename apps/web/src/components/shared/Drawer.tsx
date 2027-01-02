import { useCallback, useEffect, useId, useRef, type KeyboardEvent, type MouseEvent, type ReactNode, type Ref } from 'react';
import { acquireScrollLock } from './scrollLock';
import { tabbableNodes } from './tabbable';
import { modalAbove, trapTab, useOverlayFocusRecovery } from './overlayFocus';
import { useToastDrawerOffset } from './toastDrawerOffset';
import { useBackCloses } from './drawerBack';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

export interface DrawerProps {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  /** Tailwind max-width class for the panel. */
  width?: string;
  dataTestId?: string;
  /**
   * Blocks EVERY close affordance — backdrop click, Escape and the header X
   * (e.g. while a mutation is in flight, or while the body holds unsaved work
   * the call site wants resolved deliberately). It used to guard the backdrop
   * alone, which left the two most reflexive exits wide open.
   */
  closeDisabled?: boolean;
  /**
   * Why closing is blocked. Rendered as a real described-by node on the close
   * button rather than a `title=` tooltip, which is invisible to touch and to
   * keyboard users — the repo's tooltip rule.
   */
  closeDisabledReason?: string;
  /**
   * Ref to the title heading. When given, the heading is programmatically
   * focusable (tabIndex -1, not a tab stop) so a call site can move focus to
   * it after the body changes underneath the reader.
   */
  headingRef?: Ref<HTMLHeadingElement>;
  /**
   * For a drawer another modal can open over without taking focus from it
   * (a panel that listens for Escape on `window`): while any other modal
   * dialog is in the document, Escape is left to that layer — neither handled
   * nor swallowed here — so the topmost layer closes first. Off by default:
   * every other drawer owns Escape whatever else is open.
   */
  yieldEscapeToModalsAbove?: boolean;
  children: ReactNode;
}

export function Drawer({
  open,
  onClose,
  title,
  width = 'max-w-md',
  dataTestId = 'drawer',
  closeDisabled = false,
  closeDisabledReason,
  headingRef,
  yieldEscapeToModalsAbove = false,
  children,
}: DrawerProps) {
  const { t } = useTranslation('common');
  const panelRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<Element | null>(null);
  const titleId = useId();
  const closeReasonId = useId();

  // Moves the global toast stack to the top right while open (#14316).
  useToastDrawerOffset(open);

  // ---- a11y: focus, scroll-lock, escape, focus-trap -----------------------
  useEffect(() => {
    if (!open) return;
    triggerRef.current = document.activeElement;
    const raf = requestAnimationFrame(() => {
      // Review finding #4: search the BODY content first — the header close
      // button used to win here every time (it's first in DOM under the
      // whole-panel FOCUSABLE query), so a drawer that opened onto a form or
      // detail view always put keyboard focus on "exit" instead of the task.
      // Falls back to the panel itself (not the close button) when the body
      // has nothing focusable.
      // Runs once per open, and only if nothing has moved focus into the
      // panel yet: a frame can land after the caller (or the person) already
      // put focus somewhere deliberate, and must not take it back.
      if (panelRef.current?.contains(document.activeElement)) return;
      const [first] = tabbableNodes(bodyRef.current);
      (first ?? panelRef.current)?.focus();
    });
    const releaseScrollLock = acquireScrollLock();
    return () => {
      cancelAnimationFrame(raf);
      releaseScrollLock();
      if (triggerRef.current instanceof HTMLElement) triggerRef.current.focus();
    };
  }, [open]);

  // Focus that falls to the page body (the pressed control unmounted) comes
  // back to the panel, and Tab/Escape with focus on the body still reach it,
  // while this drawer is the top layer.
  useOverlayFocusRecovery(panelRef, {
    active: open,
    isTopLayer: () => !!panelRef.current && !modalAbove(panelRef.current, yieldEscapeToModalsAbove),
    onEscape: () => {
      if (!closeDisabled) onClose();
    },
  });

  useBackCloses(open, () => {
    // Under another window its close button cannot be pressed either.
    if (!closeDisabled && !(panelRef.current && modalAbove(panelRef.current, false))) onClose();
  });

  const handleKeyDown = useCallback(
    (e: KeyboardEvent<HTMLDivElement>) => {
      const panel = panelRef.current;
      if (e.key === 'Escape') {
        if (yieldEscapeToModalsAbove && panel && modalAbove(panel, true)) return;
        // Still swallowed while blocked: the drawer is modal either way, and
        // letting Escape bubble to an outer dialog would close the WRONG thing.
        e.stopPropagation();
        if (!closeDisabled) onClose();
        return;
      }
      // The trap is this drawer's only while it is the top layer: a modal
      // above it (portaled after it) keeps its own Tab order.
      if (e.key === 'Tab' && panel && !modalAbove(panel, yieldEscapeToModalsAbove)) trapTab(e, panel);
    },
    [onClose, closeDisabled, yieldEscapeToModalsAbove],
  );

  const handleBackdropClick = useCallback(
    (e: MouseEvent<HTMLDivElement>) => {
      if (e.target === e.currentTarget && !closeDisabled) onClose();
    },
    [onClose, closeDisabled],
  );

  if (!open || typeof document === 'undefined') return null;

  return createPortal(
    <div
      className="dialog-backdrop fixed inset-0 z-50 flex justify-end bg-background/80"
      style={{ animation: 'dialog-backdrop-in 150ms ease-out' }}
      onClick={handleBackdropClick}
      onKeyDown={handleKeyDown}
      data-testid={`${dataTestId}-backdrop`}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className={`drawer-panel flex h-full w-full ${width} flex-col border-l bg-card shadow-xl focus:outline-hidden`}
        style={{ animation: 'slide-in-from-right 220ms cubic-bezier(0.22, 1, 0.36, 1)' }}
        data-testid={dataTestId}
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b px-5 py-4">
          <h2
            id={titleId}
            ref={headingRef}
            tabIndex={headingRef ? -1 : undefined}
            className="min-w-0 break-words text-base font-semibold focus:outline-hidden"
          >
            {title}
          </h2>
          {/* aria-disabled, never `disabled`: a `disabled` button drops out of
              the focus trap AND out of the accessibility tree, so the one place
              that can explain why the drawer will not close becomes
              unreachable by exactly the users who need it. It stays rendered,
              stays tabbable, and does nothing. */}
          <button
            type="button"
            onClick={() => {
              if (!closeDisabled) onClose();
            }}
            aria-disabled={closeDisabled || undefined}
            aria-describedby={closeDisabled && closeDisabledReason ? closeReasonId : undefined}
            className={`rounded-md p-1.5 text-muted-foreground ${
              closeDisabled ? 'cursor-not-allowed opacity-50' : 'hover:bg-muted hover:text-foreground'
            }`}
            aria-label={t('actions.close')}
            data-testid={`${dataTestId}-close`}
          >
            <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M18 6 6 18M6 6l12 12" strokeLinecap="round" />
            </svg>
          </button>
        </div>
        {closeDisabled && closeDisabledReason && (
          <p
            id={closeReasonId}
            // Muted, not the warning tint the blocked ACTION uses in the
            // footer: this is a standing explanation of why the X is inert,
            // and two amber bars in one drawer read as an emergency rather
            // than as a guard.
            className="border-b bg-muted/40 px-5 py-2 text-xs text-muted-foreground"
            data-testid={`${dataTestId}-close-blocked`}
          >
            {closeDisabledReason}
          </p>
        )}
        {/* `display: contents` so this ref wrapper doesn't affect the
            drawer-panel flex layout — children stay direct flex items. */}
        <div ref={bodyRef} className="contents">
          {children}
        </div>
      </div>
    </div>,
    document.body,
  );
}

export default Drawer;
