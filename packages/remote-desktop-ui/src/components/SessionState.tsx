import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { formatViewerString } from '../strings/types';
import { useViewerStrings } from '../strings/StringsContext';
import { formatDuration } from './duration';

/**
 * The one place that tells a screen reader what state the session is in. It is
 * there before its first text. `onlyAfterAnother` is a text that is news only
 * after some other state was said. `aria-live` and no role: a page around the
 * viewer has a `status` of its own.
 */
export function StateAnnouncer({ text, onlyAfterAnother }: { text: string; onlyAfterAnother?: string }) {
  const [said, setSaid] = useState('');
  useEffect(() => setSaid((before) => (text === onlyAfterAnother && !before ? '' : text)), [text, onlyAfterAnother]);
  return <div aria-live="polite" aria-atomic="true" data-testid="viewer-state" className="sr-only">{said}</div>;
}

/** "Waiting for 1:05", counted from `since` or from when it appeared. Not read out every second. */
export function WaitingTime({ since }: { since?: number | null }) {
  const strings = useViewerStrings();
  const [appeared] = useState(() => Date.now());
  const [, tick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => tick((n) => n + 1), 1_000);
    return () => clearInterval(timer);
  }, []);
  return (
    <p className="mb-4 mt-1 text-sm tabular-nums text-gray-400">
      {formatViewerString(strings.waitingFor, { time: formatDuration(new Date(since ?? appeared)) })}
    </p>
  );
}

/** A card that asks something takes keys only after this time without one: until then they were meant for the remote. */
const QUIET_MS = 1_000;

interface CardProps {
  /** What the card says first. */
  label: string;
  className: string;
  /** The viewer goes on by itself: the focus stays with the picture, and Tab does not lead to "Cancel". */
  leavesFocus?: boolean;
  children: ReactNode;
}

const nowhere = () => !document.activeElement || document.activeElement === document.body;

/**
 * Covers the picture. Nothing typed for the remote may press its button, which
 * can end the session. While the viewer goes on by itself the picture keeps the
 * focus and swallows the keys. Any other card takes the focus when that was in
 * the picture or nowhere, never from the bar or a dialog; it is on the card,
 * not on a button, and the typing has to stop before Tab reaches one.
 */
export function StateCard({ label, className, leavesFocus = false, children }: CardProps) {
  const ref = useRef<HTMLDivElement>(null);
  const quietSince = useRef(Date.now());
  const settled = useRef(false);

  useEffect(() => {
    if (!leavesFocus) {
      const active = document.activeElement;
      if (active?.closest('[role="dialog"]')) return;
      if (nowhere() || ref.current?.parentElement?.contains(active)) ref.current?.focus({ preventScroll: true });
      return;
    }
    // A picture that is hidden or replaced meanwhile drops the focus.
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Tab' && nowhere()) e.preventDefault();
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [leavesFocus]);

  const holdTyping = (e: KeyboardEvent) => {
    if (settled.current) return;
    const now = Date.now();
    settled.current = now - quietSince.current >= QUIET_MS;
    quietSince.current = now;
    if (settled.current) return;
    e.preventDefault();
    e.stopPropagation();
  };

  return (
    <div
      ref={ref}
      role="group"
      aria-label={label}
      tabIndex={-1}
      onKeyDownCapture={leavesFocus ? undefined : holdTyping}
      className={`absolute inset-0 flex items-center justify-center p-3 outline-hidden ${className}`}
    >
      {children}
    </div>
  );
}
