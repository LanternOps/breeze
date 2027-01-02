import {
  useEffect,
  useLayoutEffect,
  useRef,
  useCallback,
  type ReactNode,
  type KeyboardEvent,
  type MouseEvent,
} from 'react';
import { createPortal } from 'react-dom';
import { acquireScrollLock } from './scrollLock';
import { modalAbove, useOverlayFocusRecovery } from './overlayFocus';
import { useToastDrawerOffset } from './toastDrawerOffset';

// Reference counter for stacked dialogs — only restore scroll when all dialogs close

type DialogMaxWidth = 'md' | 'lg' | 'xl' | '2xl' | '3xl' | '4xl' | '5xl';

const maxWidthClass: Record<DialogMaxWidth, string> = {
  md: 'max-w-md',
  lg: 'max-w-lg',
  xl: 'max-w-xl',
  '2xl': 'max-w-2xl',
  '3xl': 'max-w-3xl',
  '4xl': 'max-w-4xl',
  '5xl': 'max-w-5xl',
};

const FOCUSABLE =
  'a[href],button:not([disabled]),textarea:not([disabled]),input:not([disabled]),select:not([disabled]),[tabindex]:not([tabindex="-1"])';

/** What says that a part is still read. Not on a control: a busy button is not a body that loads. */
const LOADING = ['[data-state-loading]', '[aria-busy="true"]', '.animate-spin', '.animate-pulse']
  .map((mark) => `${mark}:not(button, button *, a, a *, select, input)`)
  .join(',');
const TYPED_IN = 'textarea,input:not([type="checkbox"],[type="radio"],[type="button"],[type="submit"],[type="reset"],[type="file"])';
/** `LoadingState` draws nothing for its first 300 ms: until then only the body that comes tells. */
const BODY_COMES_MS = 1000;

/** So much of a control that is high, such as a text area, is enough to be in view. */
const IN_VIEW_PX = 48;

/**
 * Whether a control stands below what one sees before anything scrolls: the
 * window, or a part of the panel that scrolls by itself.
 */
function standsBelowView(control: HTMLElement, panel: HTMLElement): boolean {
  const box = panel.getBoundingClientRect();
  // The panel opens a little smaller (`dialog-panel-in`): places are read as it will stand.
  const scale = box.height / panel.offsetHeight || 1;
  const middle = box.top + box.height / 2;
  const asItWillStand = (y: number) => middle + (y - middle) / scale;
  let viewEnd = window.innerHeight;
  for (let el = control.parentElement; el && panel.contains(el); el = el.parentElement) {
    if (/auto|scroll|hidden|clip/.test(getComputedStyle(el).overflowY)) viewEnd = Math.min(viewEnd, asItWillStand(el.getBoundingClientRect().bottom));
  }
  const { top, bottom } = control.getBoundingClientRect();
  // Half a pixel is rounding.
  return asItWillStand(Math.min(bottom, top + IN_VIEW_PX)) > viewEnd + 0.5;
}

/**
 * Puts the first focus in a dialog that opens: on its first control, or on the
 * panel, which has the dialog's name, while the body is still loading. The first
 * control then stands below what is to come, such as the pager of a list. A field
 * to type in keeps the focus: it is ready whatever loads beside it. A control that
 * stands further down than one sees leaves it to the panel, too: the window would
 * open scrolled, past what is to be read first.
 * Returns what ends the watch.
 */
function placeFirstFocus(panel: HTMLElement): () => void {
  const toPanel = () => panel.focus({ preventScroll: true });
  const first = panel.querySelector<HTMLElement>(FOCUSABLE);
  const typedIn = first?.matches(TYPED_IN) ?? false;
  if (!first || (!typedIn && panel.querySelector(LOADING)) || standsBelowView(first, panel)) {
    toPanel();
    return () => {};
  }
  first.focus();
  if (typedIn) return () => {};

  const observer = new MutationObserver((records) => {
    if (document.activeElement !== first) return stop();
    const above = records.flatMap((record) => [...record.addedNodes]).some(
      (node) => node instanceof Element && (node.compareDocumentPosition(first) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
        && panel.contains(node),
    );
    if (!above) return;
    stop();
    toPanel();
  });
  const stop = () => {
    window.clearTimeout(timer);
    observer.disconnect();
    for (const type of ['keydown', 'pointerdown', 'click']) document.removeEventListener(type, stop, true);
  };
  const timer = window.setTimeout(stop, BODY_COMES_MS);
  observer.observe(panel, { childList: true, subtree: true });
  // From the first key or press on, the focus is the person's.
  for (const type of ['keydown', 'pointerdown', 'click']) document.addEventListener(type, stop, true);
  return stop;
}

/* Gesture-tail guard (#3705).
 *
 * A dialog closes by tearing its portal out of the DOM, so on a REAL
 * double-click the second physical press is hit-tested AFTER the backdrop is
 * gone — against whatever now occupies those coordinates. Confirm buttons sit
 * centred over dense list and grid layouts whose rows carry live actions, so
 * the hazard is not a duplicate of the action just confirmed; it is an
 * UNRELATED action firing from the second half of the gesture.
 *
 * The discriminator is `MouseEvent.detail`, the platform click counter. It is
 * computed from the button, the time and the distance between presses rather
 * than from the DOM target, so the second press still reports `detail === 2`
 * even though it now lands on a different element.
 *
 * Confidence, honestly graded, because the whole guard leans on this: verified
 * in Chromium source (`ui/events/event.cc` gates only on matching button flags,
 * elapsed time and a <=2px position delta) and in WebKit, which on macOS simply
 * copies `NSEvent.clickCount` and so is even further from the DOM. Gecko is
 * asserted from observed behaviour, not from source. None of it is normative
 * either way — UI Events defines the counter but never says a change of target
 * must leave it alone. The latch in ConfirmDialog is the belt to these braces.
 *
 * A deliberate NEW double-click after the dialog closed begins with a press
 * whose `detail` is 1, which stands the guard down before its own second press
 * arrives — so intentional double-clicks keep working. That is also what bounds
 * the guard's lifetime: it retires on the next fresh press rather than on a
 * timer, because OS double-click intervals are configurable (the Win32
 * double-click-time API clamps at 5s, well past the ~900ms the Windows control
 * panel exposes) and any fixed ceiling would either expire before the second
 * press or linger well past it.
 *
 * KNOWN TRADE-OFF. The counter cannot distinguish "second half of an
 * accidental double-click" from "deliberate fast click at the same spot right
 * after confirming" — both arrive as `detail >= 2`, and the second one is
 * therefore swallowed. Recovery does not require waiting: any press the
 * platform counts as fresh clears the guard, so a click anywhere far enough
 * away — or the same click repeated a moment later — goes straight through.
 * Because the counter only increments for presses within a few pixels of the
 * last one, that costs at most a repeated click at the coordinates the confirm
 * button just vacated, and it errs on the side of not firing a destructive
 * command the user did not aim at.
 *
 * That includes across a client-side route change: the platform counter is not
 * reset by SPA navigation, so if `onConfirm` navigates and the new screen puts
 * a control where the confirm button was, the user's first click on it can be
 * counted as the second of a pair and swallowed. Scoping the guard by
 * coordinates would not help — a `detail >= 2` event is already, by
 * construction, within a few pixels of the click that armed it. Clicking again
 * works, which is the same recovery as every other case above. The place most likely to feel
 * it is the remote FileManager, whose table rows are double-click-to-open and
 * reflow underneath a delete confirm.
 *
 * SCOPE — deliberately narrow. This blocks the mouse/click activation tail and
 * nothing else. Handlers bound to `pointerdown`/`pointerup` are NOT covered:
 * those report `detail === 0` in current engines (de-facto again — w3c/pointer
 * events#98 is still open on whether that is required), so the same
 * discriminator cannot classify them, and suppressing them wholesale would eat
 * the opening press of a legitimate new gesture and interfere with pointer
 * capture and dragging. Keyboard- and AT-synthesised clicks also report 0 and
 * pass through untouched, by design — that one IS normative, since a click
 * dispatched with no underlying native event initialises `detail` to 0.
 */
const GUARDED_EVENTS = ['mousedown', 'mouseup', 'click', 'dblclick'] as const;

let disarmActiveGestureTailGuard: (() => void) | null = null;

export function armGestureTailGuard() {
  if (typeof document === 'undefined') return;
  // Stacked dialogs: only ever one guard installed.
  disarmActiveGestureTailGuard?.();

  const disarm = () => {
    for (const type of GUARDED_EVENTS) document.removeEventListener(type, onEvent, true);
    if (disarmActiveGestureTailGuard === disarm) disarmActiveGestureTailGuard = null;
  };

  // `UIEvent`, not React's imported `MouseEvent` — these are native events.
  function onEvent(e: Event) {
    if ((e as UIEvent).detail >= 2) {
      e.preventDefault();
      e.stopPropagation();
      // React attaches its listener to the root container, a descendant of
      // document, so stopping here in the capture phase means the tail of the
      // gesture never reaches any handler underneath.
      e.stopImmediatePropagation();
      return;
    }
    // detail <= 1 — a genuinely new gesture. Stand down and let it through.
    if (e.type === 'mousedown' || e.type === 'click') disarm();
  }

  for (const type of GUARDED_EVENTS) document.addEventListener(type, onEvent, true);
  disarmActiveGestureTailGuard = disarm;
}

/* Touch-tail guard (#14902).
 *
 * The guard above believes the platform's count of presses. For a finger that
 * is not enough: Chromium counts a second tap after some 300 ms as a new press,
 * and iOS Safari is reported to say 1 for every tap. A menu item can open a
 * question whose confirm button is drawn where the item was, so that tap would
 * answer a question nobody has read (a reboot, on a phone).
 *
 * So for TOUCH_TAIL_MS after an item was chosen by touch or pen, a tap that
 * starts within TOUCH_TAIL_PX of it does nothing, whatever its count. Here a
 * fixed time is right: nobody reads a question and answers it in half a second.
 * A tap elsewhere, a mouse and a key go through at once.
 *
 * The whole tap is swallowed, `pointerdown` to `click`, also when the finger is
 * lifted after the time is over: otherwise its click would count. Nothing but
 * the mouse events and the click is default-prevented, so a scroll that starts
 * there still scrolls. It listens on `window`, ahead of everything on the page.
 */
const TOUCH_TAIL_MS = 500;
const TOUCH_TAIL_PX = 24;
/** From lifting the finger to its click, which some browsers send late. */
const CLICK_AFTER_LIFT_MS = 400;
const TOUCH_TAIL_EVENTS = [
  'pointerdown', 'pointerup', 'pointercancel', 'touchstart', 'touchend', 'touchcancel', ...GUARDED_EVENTS,
] as const;

let disarmActiveTouchTailGuard: (() => void) | null = null;

/** `at` is where the item was tapped, in client coordinates. */
export function armTouchTailGuard(at: { clientX: number; clientY: number }) {
  if (typeof window === 'undefined') return;
  disarmActiveTouchTailGuard?.();
  const { clientX, clientY } = at;

  let over = false;
  /** Of the press under way: is it swallowed? null = its start was not seen. */
  let swallowing: boolean | null = null;
  let lifted = false;
  let timer = window.setTimeout(() => {
    over = true;
    // A tap that began in time is swallowed to its end.
    if (!swallowing) disarm();
    else if (lifted) endSoon();
  }, TOUCH_TAIL_MS);
  /** The finger is up: its click comes now, or not at all. */
  const endSoon = () => {
    window.clearTimeout(timer);
    timer = window.setTimeout(disarm, CLICK_AFTER_LIFT_MS);
  };

  const disarm = () => {
    window.clearTimeout(timer);
    for (const type of TOUCH_TAIL_EVENTS) window.removeEventListener(type, onEvent, true);
    window.removeEventListener('pagehide', disarm);
    document.removeEventListener('astro:after-swap', disarm);
    if (disarmActiveTouchTailGuard === disarm) disarmActiveTouchTailGuard = null;
  };

  const isNear = (e: Event) => {
    const point = 'changedTouches' in e ? (e as globalThis.TouchEvent).changedTouches[0] : (e as globalThis.MouseEvent);
    return point !== undefined
      && Math.abs(point.clientX - clientX) <= TOUCH_TAIL_PX
      && Math.abs(point.clientY - clientY) <= TOUCH_TAIL_PX;
  };

  function onEvent(e: Event) {
    if (e.type === 'pointerdown') {
      // A new press after the time, or a mouse: neither is the rest of a double tap.
      if (over || (e as globalThis.PointerEvent).pointerType === 'mouse') return disarm();
      swallowing = isNear(e);
      lifted = false;
    }
    // A key or a script presses without a pointer and reports 0.
    if (e.type === 'click' && (e as globalThis.MouseEvent).detail === 0 && !swallowing) return;
    if (!(swallowing ?? isNear(e))) return;

    e.stopImmediatePropagation();
    if ((GUARDED_EVENTS as readonly string[]).includes(e.type)) e.preventDefault();
    if (e.type === 'click' || e.type === 'pointercancel') {
      swallowing = null;
      if (over) disarm();
    } else if (e.type === 'pointerup') {
      lifted = true;
      if (over) endSoon();
    }
  }

  // Passive: a touch listener that is not would hold up scrolling.
  for (const type of TOUCH_TAIL_EVENTS) {
    window.addEventListener(type, onEvent, { capture: true, passive: type.startsWith('touch') });
  }
  window.addEventListener('pagehide', disarm);
  document.addEventListener('astro:after-swap', disarm);
  disarmActiveTouchTailGuard = disarm;
}

/** How long after a COMPLETED click inside the dialog a teardown still counts
 *  as caused by that click. Only decides whether to ARM; the guard's own
 *  lifetime is bounded by the next fresh press, not by this.
 *
 *  Deliberately keyed on `click`, not `mousedown`: a press that never completes
 *  a click inside the dialog — starting a text selection, then dismissing with
 *  Escape — leaves no gesture tail to guard against, and arming there would
 *  only create the opposite bug. A completed click immediately followed by an
 *  Escape close inside this window does still arm; that costs one ignored click
 *  at the vacated coordinates, the same trade-off documented above. */
const CLICK_CAUSED_CLOSE_MS = 150;

// The portal must be gone before the guard is installed, and the listener must
// be in place before the browser dispatches the next press. A layout effect's
// cleanup runs inside the commit, which is both; a passive one runs after.
const useIsomorphicLayoutEffect = typeof document !== 'undefined' ? useLayoutEffect : useEffect;

export interface DialogProps {
  open: boolean;
  /** Escape or the backdrop. A dialog that must stay while it saves does nothing here meanwhile. */
  onClose: () => void;
  /** Accessible label (used as aria-label). Ignored when `labelledBy` is set. */
  title: string;
  /** Id of a visible heading inside the dialog. When provided, the dialog is
   *  named via `aria-labelledby` instead of `aria-label`, so a screen reader
   *  doesn't announce the same text twice (once as the dialog name, once as the
   *  visible heading). */
  labelledBy?: string;
  /** Id of the text inside the dialog that is read out with its name when it
   *  opens, e.g. what a confirmed step does. Not for a whole form. */
  describedBy?: string;
  /** Maps to Tailwind max-w-{value}. Default: 'lg' */
  maxWidth?: DialogMaxWidth;
  /** Top-align instead of center. Either way the layer scrolls when the dialog is taller than the window. */
  alignTop?: boolean;
  /** Classes on the dialog panel (e.g. 'p-6', 'flex flex-col max-h-[90vh]') */
  className?: string;
  /** Set false to ignore backdrop clicks, e.g. while a form holds unsaved
   *  input. Escape still calls `onClose`, which can confirm first. Default: true */
  dismissOnBackdrop?: boolean;
  children: ReactNode;
}

export function Dialog({
  open,
  onClose,
  title,
  labelledBy,
  describedBy,
  maxWidth = 'lg',
  alignTop = false,
  className = '',
  dismissOnBackdrop = true,
  children,
}: DialogProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<Element | null>(null);

  // As with a Drawer: a toast bottom right would cover the buttons of a wide dialog.
  useToastDrawerOffset(open);

  useEffect(() => {
    if (!open) return;
    triggerRef.current = document.activeElement;
    let stopWatching = () => {};
    const raf = requestAnimationFrame(() => {
      if (!panelRef.current) return;
      // Focus already inside (an autoFocus field, or a click that beat this
      // frame) stays where it is: moving it would send the next keys elsewhere.
      if (panelRef.current.contains(document.activeElement)) return;
      stopWatching = placeFirstFocus(panelRef.current);
    });
    return () => {
      cancelAnimationFrame(raf);
      stopWatching();
      if (triggerRef.current instanceof HTMLElement) triggerRef.current.focus();
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const release = acquireScrollLock();
    return release;
  }, [open]);

  // A pressed button that is disabled while its request runs drops focus to the
  // page, where the key handler below hears nothing: Escape did nothing after a
  // refused request. Focus comes back to the panel, and Escape closes again.
  // Whether the dialog may close now is the caller's to say, in `onClose`: for
  // Escape as for the backdrop. A disabled button says nothing of it, since it
  // is as often one that has nothing to save.
  useOverlayFocusRecovery(panelRef, {
    active: open,
    isTopLayer: () => !!panelRef.current && !modalAbove(panelRef.current, false),
    onEscape: onClose,
  });

  // #3705: arm the guard as the portal is torn out — but ONLY when a completed
  // click inside the dialog could plausibly have caused the teardown (Confirm,
  // Cancel, a backdrop click). Escape with no completed click, a slow async
  // settle and a route change all leave the guard off, and arming after those
  // would let it eat a deliberate click or leak into whatever screen renders
  // next. StrictMode's extra setup/cleanup cycle is filtered out by the same
  // test, since `lastClickInsideAtRef` is still 0 at mount.
  //
  // "Plausibly" is doing real work here: this is a time window, not causation.
  // An action that settles and closes the dialog in under CLICK_CAUSED_CLOSE_MS
  // still arms. That is the conservative direction — the cost is the same one
  // ignored click documented above, at coordinates the user just clicked.
  const lastClickInsideAtRef = useRef(0);
  useIsomorphicLayoutEffect(() => {
    if (!open) return;
    return () => {
      if (Date.now() - lastClickInsideAtRef.current < CLICK_CAUSED_CLOSE_MS) {
        armGestureTailGuard();
      }
    };
  }, [open]);

  const handleKeyDown = useCallback(
    (e: KeyboardEvent<HTMLDivElement>) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
        return;
      }
      if (e.key === 'Tab' && panelRef.current) {
        const nodes = Array.from(panelRef.current.querySelectorAll<HTMLElement>(FOCUSABLE));
        if (nodes.length === 0) {
          // Nothing to go to: the focus stays. In a window on top of this one, the key is that window's.
          if (!panelRef.current.contains(document.activeElement)) return;
          e.preventDefault();
          panelRef.current.focus();
          return;
        }
        const first = nodes[0];
        const last = nodes[nodes.length - 1];
        // Focus can also be on the panel, or on text in it that took focus from a control that went.
        const active = document.activeElement;
        const beforeFirst =
          panelRef.current.contains(active) &&
          (first.compareDocumentPosition(active!) & Node.DOCUMENT_POSITION_PRECEDING) !== 0;
        if (e.shiftKey && (active === first || beforeFirst)) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    },
    [onClose],
  );

  const handleBackdropClick = useCallback(
    (e: MouseEvent<HTMLDivElement>) => {
      if (!dismissOnBackdrop || e.target !== e.currentTarget) return;
      // The layer scrolls: a click on its scroll bar is not a click beside the window.
      const { clientWidth, offsetWidth } = e.currentTarget;
      if (offsetWidth > clientWidth && e.clientX >= clientWidth) return;
      onClose();
    },
    [onClose, dismissOnBackdrop],
  );

  if (!open || typeof document === 'undefined') return null;

  return createPortal(
    <div
      // Centred by the panel's own margin: `items-center` would cut a tall panel at the top, where
      // nothing scrolls to. `py-4` leaves room for the callers' `max-h-[90vh]` and `calc(100vh-2rem)`.
      className={`dialog-backdrop fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-background/80 px-4 ${
        alignTop ? 'py-8' : 'py-4'
      }`}
      style={{ animation: 'dialog-backdrop-in 150ms ease-out' }}
      onClick={handleBackdropClick}
      onKeyDown={handleKeyDown}
      onClickCapture={() => {
        lastClickInsideAtRef.current = Date.now();
      }}
    >
      <div
        ref={panelRef}
        // `relative` in the class: hidden text in a panel that scrolls would else lengthen the layer.
        role="dialog"
        aria-modal="true"
        {...(labelledBy ? { 'aria-labelledby': labelledBy } : { 'aria-label': title })}
        aria-describedby={describedBy}
        tabIndex={-1}
        className={`dialog-panel relative ${alignTop ? '' : 'my-auto'} w-full ${maxWidthClass[maxWidth]} rounded-lg border bg-card shadow-lg focus:outline-hidden ${className}`}
        style={{ animation: 'dialog-panel-in 200ms cubic-bezier(0.25, 1, 0.5, 1)' }}
      >
        {children}
      </div>
    </div>,
    document.body,
  );
}
