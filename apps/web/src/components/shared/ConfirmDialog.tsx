import { useCallback, useEffect, useId, useLayoutEffect, useRef, type ReactNode } from 'react';
import { AlertOctagon, AlertTriangle } from 'lucide-react';
import { Dialog } from './Dialog';
import { useTranslation } from 'react-i18next';

export interface ConfirmDialogProps {
  open: boolean;
  onClose: () => void;
  onConfirm: () => void;
  title: string;
  message: ReactNode;
  confirmLabel?: string;
  /** Label of the dismiss button. Defaults to Cancel. */
  cancelLabel?: string;
  /**
   * `neutral` has no icon and the normal main button: for a question with a text
   * field, which has to look unlike the amber "Discard?" that can open above it.
   */
  variant?: 'destructive' | 'warning' | 'neutral';
  /**
   * The answer is being sent. The question stays open until that has ended,
   * for Cancel, Escape and a click beside it alike; `onClose` is not called.
   */
  isLoading?: boolean;
  /**
   * For a question that is `isLoading` while it only reads something it shows:
   * nothing is being sent, so it may be closed meanwhile. Confirm still waits.
   */
  closeWhileLoading?: boolean;
  /**
   * Blocks Confirm on a call-site precondition that is not "a request is in
   * flight" — e.g. BulkPurgeDialog's type-the-device-count gate. Kept separate
   * from `isLoading` because they differ in what they mean to the user (and in
   * the label: a disabled-but-idle button must not read "Processing…").
   */
  confirmDisabled?: boolean;
  /** data-testid for the confirm button (e2e suites are testid-only). */
  confirmTestId?: string;
  /**
   * data-testid for the dialog body. A call site cannot get this by wrapping
   * <ConfirmDialog> — Dialog renders through createPortal into document.body,
   * so a wrapper element ends up empty. Needed when a test or e2e spec must
   * assert on the dialog's TEXT (e.g. the agreement-template archive confirm,
   * which repeats the usage counts) rather than just click Confirm.
   */
  dialogTestId?: string;
  /**
   * For a question with a long list: its text scrolls inside the dialog, so the
   * buttons stay on a short screen. Not for content that opens over the dialog
   * (a menu, a combobox): the scrolling part would cut it off.
   */
  scrollBody?: boolean;
  /**
   * Opens with the focus on the dismiss button. For a dialog whose `children`
   * hold an action of their own: the focus would start there, and a second
   * Enter would run it.
   */
  startOnCancel?: boolean;
  /** Optional extra content (e.g. a note field) rendered under the message. */
  children?: ReactNode;
}

const stayOpen = () => {};

const CONFIRM_CLASS = {
  destructive: 'bg-destructive text-destructive-foreground hover:bg-destructive/90',
  warning: 'bg-warning text-warning-foreground hover:bg-warning/90',
  neutral: 'bg-primary text-primary-foreground hover:bg-primary/90',
} as const;

export function ConfirmDialog({
  open,
  onClose,
  onConfirm,
  title,
  message,
  confirmLabel,
  cancelLabel,
  variant = 'destructive',
  isLoading = false,
  closeWhileLoading = false,
  confirmDisabled = false,
  confirmTestId,
  dialogTestId,
  scrollBody = false,
  startOnCancel = false,
  children,
}: ConfirmDialogProps) {
  const { t } = useTranslation('common');
  // The focus starts on Cancel, past the message: without the tie a screen reader says only the title.
  const messageId = useId();
  // Encode severity by SHAPE, not color alone: a stop-octagon for destructive
  // (irreversible removal) vs a caution-triangle for warning (a guarded but
  // non-destructive action like activate/generate). Colorblind users and a
  // glance-read both get the distinction without relying on red-vs-amber.
  const Icon = variant === 'destructive' ? AlertOctagon : AlertTriangle;

  // #3705: single-fire latch. `disabled={isLoading}` cannot hold on the second
  // half of a double-click — it reads a value captured at render, still `false`
  // when the second click lands — and neither can a call site's own
  // `actionInProgress` flag, for the same reason. A ref reads CURRENT, so it
  // holds synchronously inside the one handler invocation.
  //
  // Call sites that keep the dialog mounted across an async action get the
  // latch released when `isLoading` settles back to false, so a failed action
  // is still retryable. Sites that unmount on confirm get a fresh ref anyway.
  //
  // The release is a LAYOUT effect so it lands in the same commit that shows
  // Confirm enabled again. A passive effect runs a task later when the render
  // came from a network response, and a press in that gap hit a held latch and
  // did nothing, while the button looked enabled.
  const cancelRef = useRef<HTMLButtonElement>(null);
  // After the effect of `Dialog`, which notes where the focus was; Dialog leaves a focus that is inside alone.
  useEffect(() => { if (open && startOnCancel) cancelRef.current?.focus(); }, [open, startOnCancel]);

  const confirmLatchRef = useRef(false);
  useLayoutEffect(() => {
    if (!open || !isLoading) confirmLatchRef.current = false;
  }, [open, isLoading]);

  // While `isLoading` the buttons stay focusable (`aria-disabled`, not
  // `disabled`): a disabled element loses focus to <body>, which lets Tab
  // escape the dialog's own trap mid-request and leaves the Drawer beneath
  // with nothing to restore focus to when the action settles.
  const handleConfirm = useCallback(() => {
    if (confirmLatchRef.current) {
      // The latch releasing depends on the call site either closing the dialog
      // or driving `isLoading`. Every current call site does one or the other,
      // but nothing enforces it, and a site that does neither would leave
      // Confirm permanently dead with no toast, log or console output — the
      // exact silent failure this component is meant to prevent. A blocked
      // click while `isLoading` is false is precisely that violation, so say so
      // in dev rather than letting site #49 discover it in production.
      if (import.meta.env.DEV && !isLoading) {
        console.warn(
          `[ConfirmDialog] "${title}": Confirm was pressed again while the ` +
            'previous press is still latched, but isLoading is false and the ' +
            'dialog is still open. onConfirm must either close the dialog or ' +
            'drive isLoading, otherwise this button is now permanently inert.',
        );
      }
      return;
    }
    confirmLatchRef.current = true;
    try {
      onConfirm();
    } catch (err) {
      // Releases the latch so the BUTTON survives a handler that throws
      // synchronously — it protects the control, not the user. Two limits worth
      // knowing: every current call site wraps async work as
      // `() => void someAsyncFn()`, whose rejection lands after this function
      // has already returned, so this branch is inert for the failure mode that
      // actually happens; and React 19 does not propagate a handler throw back
      // through dispatchEvent, it re-reports it as a window error event. So
      // rethrowing surfaces nothing to the user. Reporting the outcome of the
      // action remains the call site's job, via runAction.
      confirmLatchRef.current = false;
      throw err;
    }
  }, [onConfirm, isLoading, title]);

  // One answer for every way of closing: the window must not go while the page cannot say yet what came of it.
  const held = isLoading && !closeWhileLoading;

  return (
    <Dialog open={open} onClose={held ? stayOpen : onClose} title={title} describedBy={messageId} maxWidth="md" className={scrollBody ? 'flex max-h-full flex-col p-6' : 'p-6'}>
      <div
        className={scrollBody ? 'flex min-h-0 gap-4 overflow-y-auto' : 'flex gap-4'}
        data-testid={dialogTestId}
        // Reached by Tab, so the keyboard scrolls it too.
        {...(scrollBody ? { tabIndex: 0, role: 'group', 'aria-label': title } : {})}
      >
        {variant !== 'neutral' && (
          <div
            className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-full ${
              variant === 'destructive' ? 'bg-destructive/10' : 'bg-warning/10'
            }`}
          >
            <Icon
              className={`h-5 w-5 ${
                variant === 'destructive' ? 'text-destructive' : 'text-warning'
              }`}
              aria-hidden="true"
            />
          </div>
        )}
        {/* Else a long name, or an address without a space, would push the text past the window's edge. */}
        <div className="min-w-0 flex-1 break-words">
          <h3 className="text-base font-semibold text-foreground">{title}</h3>
          {/* Not a <p>: call sites pass lists and paragraphs, which a <p> may not hold. */}
          <div id={messageId} className="mt-1 text-sm text-muted-foreground">{message}</div>
          {children != null && <div className="mt-4">{children}</div>}
        </div>
      </div>
      <div className={`mt-6 flex justify-end gap-3${scrollBody ? ' shrink-0' : ''}`}>
        <button
          ref={cancelRef}
          type="button"
          onClick={held ? undefined : onClose}
          aria-disabled={held}
          className="rounded-md border px-4 py-2 text-sm font-medium text-foreground hover:bg-muted transition-colors aria-disabled:opacity-50 aria-disabled:cursor-not-allowed"
        >
          {cancelLabel ?? t('actions.cancel')}
        </button>
        <button
          type="button"
          onClick={isLoading || confirmDisabled ? undefined : handleConfirm}
          aria-disabled={isLoading || confirmDisabled}
          aria-busy={isLoading}
          data-testid={confirmTestId}
          className={`rounded-md px-4 py-2 text-sm font-medium transition-colors aria-disabled:opacity-50 aria-disabled:cursor-not-allowed ${CONFIRM_CLASS[variant]}`}
        >
          {isLoading ? t('states.processing') : (confirmLabel ?? t('actions.confirm'))}
        </button>
      </div>
    </Dialog>
  );
}
