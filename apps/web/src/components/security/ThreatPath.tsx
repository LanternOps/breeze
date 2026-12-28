import { useLayoutEffect, useRef, useState, type JSX } from 'react';
import { createPortal } from 'react-dom';
import { cn } from '@/lib/utils';

const HEAD = 14;
const TAIL = 30;

/** The drive or root and the file name; the folders between them are left out of a long path. */
export const shortThreatPath = (path: string): string =>
  path.length <= HEAD + TAIL + 1 ? path : `${path.slice(0, HEAD)}…${path.slice(-TAIL)}`;

/** Where the file of a threat is: short in the row, whole on focus and hover, and whole to a screen reader. */
export default function ThreatPath({ path, testId, className }: { path: string; testId: string; className?: string }): JSX.Element | null {
  const [open, setOpen] = useState(false);
  const [place, setPlace] = useState<{ top: number; left: number } | null>(null);
  const trigger = useRef<HTMLSpanElement>(null);
  const bubble = useRef<HTMLSpanElement>(null);

  useLayoutEffect(() => {
    if (!open) return setPlace(null);
    const update = () => {
      if (!trigger.current || !bubble.current) return;
      const at = trigger.current.getBoundingClientRect();
      const size = bubble.current.getBoundingClientRect();
      const { clientWidth, clientHeight } = document.documentElement;
      const above = at.bottom + size.height > clientHeight && at.top > size.height;
      setPlace({ top: above ? at.top - size.height : at.bottom, left: Math.max(8, Math.min(at.left, clientWidth - size.width - 8)) });
    };
    update();
    // The table scrolls in a box of its own.
    document.addEventListener('scroll', update, true);
    window.addEventListener('resize', update);
    return () => {
      document.removeEventListener('scroll', update, true);
      window.removeEventListener('resize', update);
    };
  }, [open, path]);

  if (!path) return null;
  const short = shortThreatPath(path);
  // Nothing is left out: no stop for the keyboard, and nothing to open.
  if (short === path) {
    return <span data-testid={testId} className={cn('block break-all text-xs text-muted-foreground', className)}>{path}</span>;
  }
  return (
    <span
      ref={trigger}
      data-testid={testId}
      tabIndex={0}
      onFocus={() => setOpen(true)}
      onBlur={() => setOpen(false)}
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
      onKeyDown={(event) => { if (event.key === 'Escape') setOpen(false); }}
      className={cn('block w-fit break-all rounded-sm text-xs text-muted-foreground focus:outline-hidden focus-visible:ring-2 focus-visible:ring-ring', className)}
    >
      <span aria-hidden="true">{short}</span>
      <span className="sr-only">{path}</span>
      {open && createPortal(
        <span
          ref={bubble}
          role="tooltip"
          style={{ top: place?.top ?? 0, left: place?.left ?? 0, visibility: place ? 'visible' : 'hidden' }}
          className="fixed z-50 block max-w-[min(32rem,calc(100vw-1rem))] break-all rounded-md border bg-card px-3 py-2 text-left text-xs font-normal text-foreground shadow-lg"
        >
          {path}
        </span>,
        document.body,
      )}
    </span>
  );
}
