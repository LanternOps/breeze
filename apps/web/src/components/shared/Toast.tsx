import { useState, useEffect, useCallback, useId, useLayoutEffect, useRef, type FocusEvent, type KeyboardEvent, type ReactNode } from 'react';
import { AlertTriangle, CheckCircle, MessageSquare, X, Undo2, XCircle } from 'lucide-react';
import { useTranslation } from 'react-i18next';
// Initializes the shared i18next singleton. Islands hydrate independently, so
// an island that hydrates before whichever other island happens to pull i18n in
// would otherwise render raw keys (and mismatch the SSR markup).
import '../../lib/i18n';
import { focusMain } from '../../lib/mainFocus';
import { startUndoClock, UNDO_MS, type UndoClock } from '../../lib/undoClock';
import { useMenuIsOpen } from './useMenuIsOpen';
import { useToastPhonePlace } from './useToastPhonePlace';

interface ToastData {
  id: string;
  message: string;
  /** `message` made again at each drawing. For a read that fails while the page comes up, before the person's language is there. */
  messageNow?: () => string;
  detail?: string;
  type: 'success' | 'error' | 'undo' | 'warning' | 'info';
  onUndo?: () => void;
  /** One labelled action button (any type); the toast closes after it runs. */
  action?: { label: string; onClick: () => void };
  /**
   * Milliseconds before auto-dismiss (default 5000). `0` keeps the toast until
   * dismissed. With a button (Undo, an action, Copy) it is never less than
   * `UNDO_MS`, and the time stands still while the focus or the mouse is on it.
   */
  duration?: number;
  /**
   * The clock of the request that waits for this Undo (`sendAfterUndo`), in
   * place of `duration`: the toast goes when the request does, and closing the
   * toast sends it.
   */
  clock?: UndoClock;
  /** A value (e.g. a manual invite link) shown in a read-only field with a copy button. */
  copyValue?: string;
  copyLabel?: string;
  copiedLabel?: string;
}

// Single emitter slot: only one ToastContainer is ever the registered emitter at
// a time (see the effect below — a second mount overwrites rather than adds a
// listener). This is why showToast cannot fan a single call out to multiple
// toasts. The "duplicate success toasts" reported in #1301 were an Astro/Vite
// *dev-server* render double-invoke (no <StrictMode> in the app; prod ships
// production React), verified absent in a production build. Do NOT add a
// time-window dedupe here to "fix" duplicates — it silently drops two
// legitimately-distinct identical successes (e.g. two quick "Saved" toasts). The
// rejected PR #1332 took that path; the call-count guard in runAction.test.ts
// asserts the real single-emit invariant instead.
//
// The slot and the pre-mount queue live on `globalThis`, NOT at module scope,
// because delivery must survive *module duplication*. Under Astro 7 / Vite 8 dev
// each astro-island gets its own module graph, so the island that calls
// showToast and the island that renders <ToastContainer /> can end up holding
// two different copies of this module. With module-scope state that split the
// emitter from the container: every toast queued into a `pendingToasts` array
// nothing ever drained, so app-wide runAction feedback silently vanished on the
// dev server (#2014). A production `astro build` dedupes this file into one
// shared chunk, which is why it only ever reproduced under `astro dev`.
// Keying off globalThis means all copies share one bus.
//
// Deliberately NOT a `window` CustomEvent bus (the other option floated on
// #2014): event listeners *accumulate*, so two simultaneously-mounted containers
// would each render the same emit and resurrect the #1301 double-toast symptom.
// One overwritable emitter slot stays the invariant — only its home changes.
interface ToastBus {
  emit: ((toast: Omit<ToastData, 'id'>) => void) | null;
  pending: Array<Omit<ToastData, 'id'>>;
}

// Version the key: a future shape change to ToastBus must not be handed a stale
// object left on globalThis by an older still-cached module copy during an HMR
// or partial-reload session.
type ToastBusHolder = typeof globalThis & { __breezeToastBus_v1?: ToastBus };

function toastBus(): ToastBus {
  const holder = globalThis as ToastBusHolder;
  const existing = holder.__breezeToastBus_v1;
  if (existing) return existing;
  const created: ToastBus = { emit: null, pending: [] };
  holder.__breezeToastBus_v1 = created;
  return created;
}

// Queueing while no container is mounted is LEGITIMATE (flush-on-mount, #720)
// — so queueing itself must not warn. But an unbounded queue is how #2014 stayed
// invisible: toasts piled up forever with no signal until a QA sweep noticed the
// missing feedback. A queue this deep means nothing is draining it, which is
// never normal, so cap it and say so out loud.
const MAX_PENDING_TOASTS = 50;

export function showToast(toast: Omit<ToastData, 'id'>) {
  const bus = toastBus();
  if (bus.emit) {
    bus.emit(toast);
    return;
  }
  bus.pending.push(toast);
  if (bus.pending.length > MAX_PENDING_TOASTS) {
    const dropped = bus.pending.shift();
    console.warn(
      `[Toast] ${MAX_PENDING_TOASTS}+ toasts queued with no ToastContainer registered — ` +
        'nothing is draining the queue, so action feedback is being lost. ' +
        'Is <ToastContainer /> mounted on this page (see DashboardLayout.astro)? ' +
        `Dropped oldest: ${dropped?.message ?? '(unknown)'}`
    );
  }
}

// Visible for tests so each case starts with no carried-over queue state.
export function _resetToastQueueForTests() {
  const bus = toastBus();
  bus.pending.length = 0;
  bus.emit = null;
}

/** Goes to the newest message with a button, and again to the one before it. */
const TOAST_KEY = 'F8';
const PLAIN_MS = 5000;
/** A message and its button of up to this many letters together stand side by side, in two lines at most. */
const ONE_ROW_CHARS = 50;

/** A toast on the page. */
interface ShownToast extends ToastData {
}

const hasButton = (toast: Omit<ToastData, 'id'>): boolean =>
  Boolean((toast.type === 'undo' && toast.onUndo) || toast.action || toast.copyValue);

function CopyField({ value, label = 'Copy', copiedLabel = 'Copied' }: { value: string; label?: string; copiedLabel?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <span className="mt-2 flex items-center gap-2">
      <input
        type="text"
        readOnly
        value={value}
        className="min-w-0 flex-1 rounded border bg-background px-2 py-1 text-xs text-foreground"
        onFocus={e => e.target.select()}
      />
      <button
        type="button"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(value);
            setCopied(true);
            setTimeout(() => setCopied(false), 2000);
          } catch { /* clipboard not available */ }
        }}
        data-toast-button
        aria-keyshortcuts={TOAST_KEY}
        className="shrink-0 rounded bg-primary px-2 py-1 text-xs font-medium text-primary-foreground transition hover:opacity-90"
      >
        {copied ? copiedLabel : label}
      </button>
    </span>
  );
}

/** Holds the clock while the focus or the pointer is on the toast. */
function useHold(clock: UndoClock | undefined): { start(): void; stop(): void } {
  const release = useRef<(() => void) | null>(null);
  const start = () => { release.current ??= clock?.hold() ?? null; };
  const stop = () => {
    release.current?.();
    release.current = null;
  };
  // A toast that goes with its page must not hold its request for ever.
  useEffect(() => () => release.current?.(), []);
  return { start, stop };
}

interface ToastItemProps {
  toast: ShownToast;
  /** Its place in the stack: the toasts lie in two regions, but are seen in the order in which they came. */
  order: number;
  /** Closed without its button. */
  onClose: () => void;
  /** Its button was pressed. */
  onPressed: () => void;
  /** It goes while it has the focus. */
  onLeaveWithFocus: () => void;
}

const ROOM = 'calc(100vw - var(--breeze-toast-right, 1.5rem) - 1.5rem)';

function ToastItem({ toast, order, onClose, onPressed, onLeaveWithFocus }: ToastItemProps) {
  const { t } = useTranslation('common');
  const isError = toast.type === 'error';
  const isWarning = toast.type === 'warning';
  const withButton = hasButton(toast);
  const messageId = useId();

  const heldClock = withButton ? toast.clock : undefined;
  const focusHold = useHold(heldClock);
  const pointerHold = useHold(heldClock);

  const ref = useRef<HTMLDivElement>(null);
  const leaveWithFocus = useRef(onLeaveWithFocus);
  leaveWithFocus.current = onLeaveWithFocus;
  // The clean-up of a layout effect runs while the toast is still in the page.
  useLayoutEffect(() => {
    const node = ref.current;
    return () => { if (node?.contains(document.activeElement)) leaveWithFocus.current(); };
  }, []);

  const keyHint: ReactNode = withButton && (
    <span className="hidden shrink-0 md:inline">
      <kbd aria-hidden="true" className="rounded border bg-muted px-1 font-mono text-[11px] text-muted-foreground">{TOAST_KEY}</kbd>
      <span className="sr-only">{t('shared.toast.keyHint')}</span>
    </span>
  );
  const actionButton = toast.action && (
    <button
      type="button"
      data-testid="toast-action"
      data-toast-button
      aria-describedby={messageId}
      aria-keyshortcuts={TOAST_KEY}
      onClick={() => { toast.action?.onClick(); onPressed(); }}
      className={`shrink-0 rounded px-2 py-1 text-xs font-medium transition-colors ${
        isError ? 'text-destructive-foreground underline hover:bg-destructive-foreground/10' : 'text-primary hover:bg-muted'
      }`}
    >
      {toast.action.label}
    </button>
  );
  const undoButton = toast.type === 'undo' && toast.onUndo && (
    <button
      type="button"
      data-toast-button
      aria-describedby={messageId}
      aria-keyshortcuts={TOAST_KEY}
      onClick={() => { toast.onUndo?.(); onPressed(); }}
      className="flex items-center gap-1 rounded px-2 py-1 text-xs font-medium text-primary hover:bg-muted transition-colors"
    >
      <Undo2 className="h-3 w-3" />
      {t('shared.toast.undo')}
    </button>
  );
  // Beside a detail or a long message the button would leave the text a narrow column.
  const labelChars = (toast.action?.label.length ?? 0) + (undoButton ? t('shared.toast.undo').length : 0);
  const message = toast.messageNow?.() ?? toast.message;
  const buttonUnderText = Boolean(toast.detail) || message.length + labelChars > ONE_ROW_CHARS;

  return (
    <div
      ref={ref}
      aria-atomic="true"
      data-testid="toast"
      data-toast-type={toast.type}
      data-toast-order={order}
      onFocus={focusHold.start}
      onBlur={(event) => {
        // Another window took the focus: the button is still the active element, and the person comes back to it.
        if (focusStaysIn(event)) return;
        focusHold.stop();
      }}
      // Not `onMouseEnter`: a browser makes one of a tap, and nothing ends it.
      onPointerEnter={pointerHold.start}
      onPointerLeave={pointerHold.stop}
      className={`flex items-center gap-3 rounded-lg border px-4 py-3 shadow-lg animate-in ${
        isError
          ? 'bg-destructive text-destructive-foreground border-destructive/40'
          : isWarning
            ? 'bg-card border-warning/50'
            : 'bg-card'
      }`}
      // At most what the screen leaves with the stack's usual room on the left as
      // well. Not a percentage: the shrink-wrapped stack would resolve it against itself.
      style={{ minWidth: `min(280px, ${ROOM})`, maxWidth: `min(400px, ${ROOM})`, order }}
    >
      {isError ? (
        <XCircle className="h-4 w-4 shrink-0" />
      ) : isWarning ? (
        <AlertTriangle className="h-4 w-4 shrink-0 text-warning" />
      ) : toast.type === 'info' ? (
        <MessageSquare className="h-4 w-4 shrink-0 text-muted-foreground" />
      ) : (
        <CheckCircle className="h-4 w-4 shrink-0 text-success" />
      )}
      <span className={`min-w-0 flex-1 text-sm [overflow-wrap:anywhere] ${isError ? '' : 'text-foreground'}`}>
        <span id={messageId}>
          {message}
          {toast.detail && (
            <span className="mt-0.5 block text-xs opacity-80">{toast.detail}</span>
          )}
        </span>
        {toast.copyValue && (
          <CopyField value={toast.copyValue} label={toast.copyLabel} copiedLabel={toast.copiedLabel} />
        )}
        {buttonUnderText && (undoButton || actionButton) && (
          // -ml-2 takes back the button's own padding: its label lines up with the text.
          <span className="-ml-2 mt-1 flex justify-start">{undoButton}{actionButton}</span>
        )}
      </span>
      {!buttonUnderText && undoButton}
      {!buttonUnderText && actionButton}
      {keyHint}
      <button
        type="button"
        data-testid="toast-dismiss"
        onClick={onClose}
        aria-label={t('shared.toast.dismiss')}
        aria-describedby={messageId}
        className={`rounded p-0.5 transition-colors ${
          isError
            ? 'text-destructive-foreground/70 hover:text-destructive-foreground'
            : 'text-muted-foreground hover:text-foreground'
        }`}
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}

const focusStaysIn = ({ currentTarget, relatedTarget }: FocusEvent<HTMLElement>): boolean =>
  currentTarget.contains(relatedTarget) || currentTarget.contains(document.activeElement);

export default function ToastContainer() {
  const [toasts, setToasts] = useState<ShownToast[]>([]);

  const remove = useCallback((id: string) => {
    setToasts(prev => prev.filter(t => t.id !== id));
  }, []);

  const addToast = useCallback((toast: Omit<ToastData, 'id'>) => {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const ms = hasButton(toast) ? Math.max(toast.duration ?? 0, UNDO_MS) : toast.duration || PLAIN_MS;
    // `duration: 0` is sticky: it stays until dismissed.
    const clock = toast.clock ?? (toast.duration === 0 ? undefined : startUndoClock(ms));
    setToasts(prev => [...prev, { ...toast, id, clock }]);
    clock?.onEnd(() => remove(id));
  }, [remove]);

  useEffect(() => {
    const bus = toastBus();
    bus.emit = addToast;
    const queued = bus.pending.splice(0, bus.pending.length); // snapshot+clear, no destructive drain mid-loop
    queued.forEach(addToast);
    return () => { if (bus.emit === addToast) bus.emit = null; }; // don't clobber a newer registration
  }, [addToast]);

  const stack = useRef<HTMLDivElement>(null);
  const phonePlace = useToastPhonePlace(stack, toasts.length > 0);
  const menuIsOpen = useMenuIsOpen(toasts.length > 0);
  /** Where the focus was before it came to the messages; undefined while it is not on one. */
  const cameFrom = useRef<Element | null | undefined>(undefined);
  const goBack = useCallback(() => {
    const origin = cameFrom.current;
    cameFrom.current = undefined;
    if (origin instanceof HTMLElement && origin.isConnected) {
      origin.focus({ preventScroll: true });
      if (document.activeElement === origin) return;
    }
    focusMain();
  }, []);

  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== TOAST_KEY || event.repeat || event.defaultPrevented) return;
      if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
      const buttons = [...(stack.current?.querySelectorAll<HTMLElement>('[data-toast-order]') ?? [])]
        .sort((a, b) => Number(a.dataset.toastOrder) - Number(b.dataset.toastOrder))
        .map((item) => item.querySelector<HTMLElement>('[data-toast-button]'))
        .filter((button) => button !== null);
      if (buttons.length === 0) return;
      event.preventDefault();
      const at = buttons.findIndex((button) => button.closest('[data-testid="toast"]')?.contains(document.activeElement));
      buttons[at > 0 ? at - 1 : buttons.length - 1]!.focus();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const item = (toast: ShownToast) => (
    <ToastItem
      key={toast.id}
      toast={toast}
      order={toasts.indexOf(toast)}
      onClose={() => { if (toast.clock) toast.clock.finish(); else remove(toast.id); }}
      onPressed={() => { toast.clock?.cancel(); remove(toast.id); }}
      onLeaveWithFocus={goBack}
    />
  );

  return (
    // Bottom-right. The offset is a variable so a page with a sticky right rail
    // (the quote editor's Live totals + Terms panel, whose lower controls the
    // stock anchor visually overlapped) can lift the toast for itself via
    // useToastRailOffset (./toastRailOffset.ts) — see that module's note and the
    // matching rule in styles/globals.css.
    // z-index was never the issue: the toast sat on top of the rail's
    // interactive controls, so the anchor is what has to move.
    // z-70 sits above every modal layer (Dialog/Drawer z-50, nested modals
    // z-60), which portal later and won the z-50 tie, hiding errors (#11821).
    // Every edge is a variable: with a dock tool open (data-toast-dock, #14085)
    // the stack moves clear of the dock's composer.
    <div
      ref={stack}
      // An open menu lies above the stack: a message that stays would cover its entries (#14905). Not once F8 put the keyboard in it.
      // Many that wait for Undo: the oldest stay within reach. Not for a few, whose shadow it would cut.
      className={`fixed ${menuIsOpen ? 'z-10' : 'z-70'} focus-within:z-70! flex flex-col gap-2 ${toasts.length > 4 ? 'max-h-[calc(100dvh-8rem)] overflow-y-auto' : ''}`}
      style={{
        bottom: phonePlace?.bottom ?? 'var(--breeze-toast-bottom, 1.5rem)',
        right: 'var(--breeze-toast-right, 1.5rem)',
        top: phonePlace?.top ?? 'var(--breeze-toast-top, auto)',
        left: 'var(--breeze-toast-left, auto)',
        // Above a tall bar on a phone the stack begins higher, so it may be less high.
        maxHeight: toasts.length > 4 && phonePlace && phonePlace.bottom !== 'auto' ? `min(100dvh - 8rem, 100dvh - ${phonePlace.bottom} - 1rem)` : undefined,
      }}
      data-testid="toast-container"
      onFocus={(event) => { if (cameFrom.current === undefined) cameFrom.current = event.relatedTarget; }}
      onBlur={(event) => { if (!focusStaysIn(event)) cameFrom.current = undefined; }}
      onKeyDown={(event: KeyboardEvent) => {
        if (event.key !== 'Escape') return;
        // Back to the page; what is open there does not hear this Escape.
        event.preventDefault();
        event.stopPropagation();
        goBack();
      }}
    >
      {/* A screen reader reads what is added to a region that was there before, so both stay
          mounted while they are empty. They are `display: contents`, and `order` keeps the toasts
          one stack. `aria-atomic` is on each toast: one is read whole, not the others with it. */}
      <div role="alert" aria-live="assertive" aria-atomic="false" className="contents">
        {toasts.filter((toast) => toast.type === 'error').map(item)}
      </div>
      <div role="status" aria-live="polite" aria-atomic="false" className="contents">
        {toasts.filter((toast) => toast.type !== 'error').map(item)}
      </div>
    </div>
  );
}
