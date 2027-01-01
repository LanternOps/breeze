import { useState, useEffect, useCallback } from 'react';
import { AlertTriangle, CheckCircle, MessageSquare, X, Undo2, XCircle } from 'lucide-react';
import { useTranslation } from 'react-i18next';
// Initializes the shared i18next singleton. Islands hydrate independently, so
// an island that hydrates before whichever other island happens to pull i18n in
// would otherwise render raw keys (and mismatch the SSR markup).
import '../../lib/i18n';

interface ToastData {
  id: string;
  message: string;
  detail?: string;
  type: 'success' | 'error' | 'undo' | 'warning' | 'info';
  onUndo?: () => void;
  /** One labelled action button (any type); the toast closes after it runs. */
  action?: { label: string; onClick: () => void };
  /** Milliseconds before auto-dismiss (default 5000). `0` keeps the toast until dismissed. */
  duration?: number;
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
        className="shrink-0 rounded bg-primary px-2 py-1 text-xs font-medium text-primary-foreground transition hover:opacity-90"
      >
        {copied ? copiedLabel : label}
      </button>
    </span>
  );
}

export default function ToastContainer() {
  const { t } = useTranslation('common');
  const [toasts, setToasts] = useState<ToastData[]>([]);

  const addToast = useCallback((toast: Omit<ToastData, 'id'>) => {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    setToasts(prev => [...prev, { ...toast, id }]);
    if (toast.duration === 0) return; // sticky: stays until dismissed
    setTimeout(() => {
      setToasts(prev => prev.filter(t => t.id !== id));
    }, toast.duration || 5000);
  }, []);

  useEffect(() => {
    const bus = toastBus();
    bus.emit = addToast;
    const queued = bus.pending.splice(0, bus.pending.length); // snapshot+clear, no destructive drain mid-loop
    queued.forEach(addToast);
    return () => { if (bus.emit === addToast) bus.emit = null; }; // don't clobber a newer registration
  }, [addToast]);

  const dismiss = (id: string) => {
    setToasts(prev => prev.filter(t => t.id !== id));
  };

  // `order`: the two regions are `display: contents`, so on screen the toasts
  // stay one stack in the order in which they came.
  const draw = (toast: ToastData, order: number) => {
    const isError = toast.type === 'error';
    const isWarning = toast.type === 'warning';
    const actionButton = toast.action && (
      <button
        type="button"
        data-testid="toast-action"
        onClick={() => { toast.action?.onClick(); dismiss(toast.id); }}
        className={`shrink-0 rounded px-2 py-1 text-xs font-medium transition-colors ${
          isError ? 'text-destructive-foreground underline hover:bg-destructive-foreground/10' : 'text-primary hover:bg-muted'
        }`}
      >
        {toast.action.label}
      </button>
    );
    // Beside a detail the button would leave the text a narrow column.
    const actionUnderText = Boolean(toast.detail);
    return (
      <div
        key={toast.id}
        aria-atomic="true"
        data-testid="toast"
        data-toast-type={toast.type}
        className={`flex items-center gap-3 rounded-lg border px-4 py-3 shadow-lg animate-in ${
          isError
            ? 'bg-destructive text-destructive-foreground border-destructive/40'
            : isWarning
              ? 'bg-card border-warning/50'
              : 'bg-card'
        }`}
        // 280px, or what the screen leaves beside the stack's right edge (a
        // phone-width dock moves that edge in). Not a percentage: the
        // shrink-wrapped stack would resolve it against itself.
        style={{ minWidth: 'min(280px, calc(100vw - var(--breeze-toast-right, 1.5rem) - 1rem))', maxWidth: 400, order }}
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
        <span className={`flex-1 text-sm ${isError ? '' : 'text-foreground'}`}>
          {toast.message}
          {toast.detail && (
            <span className="mt-0.5 block text-xs opacity-80">{toast.detail}</span>
          )}
          {toast.copyValue && (
            <CopyField value={toast.copyValue} label={toast.copyLabel} copiedLabel={toast.copiedLabel} />
          )}
          {actionUnderText && actionButton && (
            // -ml-2 takes back the button's own padding: its label lines up with the text.
            <span className="-ml-2 mt-1 flex justify-start">{actionButton}</span>
          )}
        </span>
        {toast.type === 'undo' && toast.onUndo && (
          <button
            type="button"
            onClick={() => { toast.onUndo?.(); dismiss(toast.id); }}
            className="flex items-center gap-1 rounded px-2 py-1 text-xs font-medium text-primary hover:bg-muted transition-colors"
          >
            <Undo2 className="h-3 w-3" />
            {t('shared.toast.undo')}
          </button>
        )}
        {!actionUnderText && actionButton}
        <button
          type="button"
          onClick={() => dismiss(toast.id)}
          aria-label={t('shared.toast.dismiss')}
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
  };
  const inOrder = toasts.map((toast, order) => ({ toast, order }));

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
      className="fixed z-70 flex flex-col gap-2"
      style={{
        bottom: 'var(--breeze-toast-bottom, 1.5rem)',
        right: 'var(--breeze-toast-right, 1.5rem)',
        top: 'var(--breeze-toast-top, auto)',
        left: 'var(--breeze-toast-left, auto)',
      }}
      data-testid="toast-container"
    >
      {/* A screen reader reads what is added to a region that was there before, so both stay
          mounted while they are empty. `aria-atomic` is on each toast: one is read whole, not the
          others with it. */}
      <div role="alert" aria-live="assertive" aria-atomic="false" className="contents">
        {inOrder.filter(({ toast }) => toast.type === 'error').map(({ toast, order }) => draw(toast, order))}
      </div>
      <div role="status" aria-live="polite" aria-atomic="false" className="contents">
        {inOrder.filter(({ toast }) => toast.type !== 'error').map(({ toast, order }) => draw(toast, order))}
      </div>
    </div>
  );
}
