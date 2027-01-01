import { useEffect, useRef, useState, type ReactNode } from 'react';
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

interface CardProps {
  /** What the card says first. */
  label: string;
  className: string;
  children: ReactNode;
}

/**
 * Covers the picture. It takes the keyboard focus when that was in the picture,
 * which sends nothing any more, or nowhere; never from the bar. The focus is on
 * the card, not on its button: a key that was meant for the remote presses nothing.
 */
export function StateCard({ label, className, children }: CardProps) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const active = document.activeElement;
    if (active?.closest('[role="dialog"]')) return;
    const card = ref.current;
    if (!active || active === document.body || card?.parentElement?.contains(active)) card?.focus({ preventScroll: true });
  }, []);
  return (
    <div
      ref={ref}
      role="group"
      aria-label={label}
      tabIndex={-1}
      className={`absolute inset-0 flex items-center justify-center p-3 outline-hidden ${className}`}
    >
      {children}
    </div>
  );
}
