import { useEffect, useRef, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';

/** m:ss — seconds always two digits, minutes unpadded. */
export function formatCountdown(remainingMs: number): string {
  const totalSeconds = Math.max(0, Math.ceil(remainingMs / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

type IdleWarningDialogProps = {
  remainingMs: number;
  /**
   * A durable idle logout is in flight. Set by any `runIdleLogout()` — the
   * countdown reaching zero, or the 30s heartbeat's own idle check crossing the
   * budget while the modal is up.
   */
  signingOut: boolean;
  onStay: () => void;
};

/** After a press the browser moves the focus itself: first let it. */
const AFTER_PRESS_MS = 50;

const isNowhere = (el: Element | null): boolean => !el || el === document.body;

/**
 * Takes the focus, and gives it back where it was. Any key and any press answers
 * the warning at once, while it is still down. Given back at that moment, the
 * same key would type into the field or send its form, so this waits until it is
 * up. It is the person's own work that waits there: one key only takes the
 * warning away, also Tab. A press on something else goes where it was made.
 */
function useBorrowedFocus(target: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const before = document.activeElement;
    target.current?.focus();
    let held: 'key' | 'press' | null = null;
    const onKeyDown = () => { held = 'key'; };
    const onPress = () => { held = 'press'; };
    const onRelease = () => { held = null; };
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('mousedown', onPress, true);
    window.addEventListener('touchstart', onPress, true);
    window.addEventListener('keyup', onRelease, true);
    window.addEventListener('mouseup', onRelease, true);

    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('mousedown', onPress, true);
      window.removeEventListener('touchstart', onPress, true);
      window.removeEventListener('keyup', onRelease, true);
      window.removeEventListener('mouseup', onRelease, true);

      const giveBack = () => {
        if (before instanceof HTMLElement && before !== document.body && before.isConnected) before.focus();
      };
      const giveBackIfNowhere = () => { if (isNowhere(document.activeElement)) giveBack(); };
      if (held === null) {
        giveBackIfNowhere();
        return;
      }
      if (held === 'press') {
        // Not on the release: the pressed button is gone, and a touch that began on it ends unseen.
        setTimeout(giveBackIfNowhere, AFTER_PRESS_MS);
        return;
      }
      const onUp = (event: Event) => {
        // `blur` only of the window itself: a key that is let go in another window is not seen here.
        if (event.type === 'blur' && event.target !== window) return;
        window.removeEventListener('keyup', onUp, true);
        window.removeEventListener('blur', onUp, true);
        giveBack();
      };
      window.addEventListener('keyup', onUp, true);
      window.addEventListener('blur', onUp, true);
    };
  }, [target]);
}

/**
 * Idle-timeout warning.
 *
 * The shared `Dialog` primitive (`../shared/Dialog.tsx`, focus trap + Escape +
 * scroll lock) exists and is deliberately NOT used here. This modal is answered
 * by AdminSessionManager's global deliberate-activity handler: any keydown,
 * mousedown or touchstart ANYWHERE dismisses it and extends the session. A
 * focus trap and an Escape-to-close binding have nothing to bind against under
 * those semantics — every key is already a dismiss — and the dialog must render
 * inside the `transition:persist` session island rather than a portal owned by
 * a different tree. So it stays a plain overlay.
 */
export default function IdleWarningDialog({ remainingMs, signingOut, onStay }: IdleWarningDialogProps) {
  const { t } = useTranslation('auth');
  const stayRef = useRef<HTMLButtonElement>(null);
  useBorrowedFocus(stayRef);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-background/80 px-4 py-8">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="idle-warning-title"
        aria-describedby="idle-warning-body"
        data-testid="idle-warning-dialog"
        className="w-full max-w-md rounded-lg border bg-card p-6 shadow-xs"
      >
        <h2 id="idle-warning-title" className="text-lg font-semibold">
          {t('idleWarning.title')}
        </h2>
        <p id="idle-warning-body" className="mt-2 text-sm text-muted-foreground" data-testid="idle-warning-body">
          {signingOut
            ? t('idleWarning.signingOut')
            : t('idleWarning.body', { countdown: formatCountdown(remainingMs) })}
        </p>
        {/* Only the end is said; a countdown that is read out every second would drown it. */}
        <p role="status" className="sr-only">{signingOut ? t('idleWarning.signingOut') : null}</p>
        <div className="mt-6 flex justify-end">
          <button
            type="button"
            ref={stayRef}
            onClick={() => { if (!signingOut) onStay(); }}
            aria-disabled={signingOut || undefined}
            data-testid="idle-warning-stay"
            className="inline-flex h-10 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:opacity-90 aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
          >
            {t('idleWarning.staySignedIn')}
          </button>
        </div>
      </div>
    </div>
  );
}
