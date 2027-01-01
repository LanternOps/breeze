import { useEffect, useRef, useState } from 'react';
import { Search } from 'lucide-react';
import { cn } from '@/lib/utils';

/** The search waits this long after the last key before the list changes. */
export const SEARCH_DEBOUNCE_MS = 300;

/** From its base width it takes free space of the bar, up to a limit, so a longer hint is read whole. */
const IN_BAR = 'shrink-0 max-sm:min-h-10 sm:w-44 sm:max-w-96 sm:grow xl:w-56';
/** As `FilterSelect`, which stands beside it. */
const FRAMED = 'h-10 w-full min-w-0 rounded-md border bg-background px-3 focus-within:ring-2 focus-within:ring-ring sm:w-60';

interface SearchBoxProps {
  value: string;
  onChange(next: string): void;
  /** What it looks in: both the placeholder and the accessible name. */
  scope: string;
  wait?: boolean;
  /** The most characters the server searches by. */
  maxLength?: number;
  /** For a box that stands outside a `FilterBar`: it draws the frame of a field itself. */
  framed?: boolean;
  /** Another width or height of the frame (`sm:w-96`, `sm:h-9`). */
  className?: string;
  testId: string;
}

/** The search box of a list. A press anywhere in it, on the icon or beside the text, goes into the field. */
export function SearchBox({ value, onChange, scope, wait = true, maxLength, framed = false, className, testId }: SearchBoxProps) {
  const [text, setText] = useState(value);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const stop = () => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
  };

  // A search changed from elsewhere (Clear, Back) wins over text still waiting.
  useEffect(() => {
    stop();
    setText(value);
  }, [value]);
  useEffect(() => stop, []);

  const send = (next: string) => {
    stop();
    if (next !== value) onChange(next);
  };
  const type = (next: string) => {
    setText(next);
    stop();
    if (!wait) return send(next);
    timer.current = setTimeout(() => send(next), SEARCH_DEBOUNCE_MS);
  };

  return (
    // A label passes the press on to its field, which keeps the focus it has: leaving it would send the text early.
    <label
      className={cn('flex cursor-text items-center gap-2', framed ? FRAMED : IN_BAR, className)}
      onMouseDown={(event) => { if (!(event.target instanceof HTMLInputElement)) event.preventDefault(); }}
    >
      <Search className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      <input
        type="text"
        data-list-search=""
        value={text}
        placeholder={scope}
        maxLength={maxLength}
        aria-label={scope}
        onChange={(event) => type(event.target.value)}
        // Leaving the box sends what is waiting, so nothing arrives after the next action.
        onBlur={() => timer.current !== null && send(text)}
        onKeyDown={(event) => {
          if (event.key === 'Enter') send(text);
          if (event.key !== 'Escape' || text === '') return;
          // Only the box is cleared; a drawer or dialog around the list stays open.
          event.preventDefault();
          event.stopPropagation();
          setText('');
          send('');
        }}
        data-testid={testId}
        className="w-full min-w-0 appearance-none border-0 bg-transparent p-0 text-sm placeholder:text-muted-foreground focus:outline-hidden focus:ring-0"
      />
    </label>
  );
}
