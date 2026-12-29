import { useEffect, useRef, useState } from 'react';
import { Search } from 'lucide-react';

/** The search waits this long after the last key before the list changes. */
export const SEARCH_DEBOUNCE_MS = 300;

/** The bar's search box. `scope` says what it looks in; it is both the placeholder and the accessible name. */
export function SearchBox({ value, onChange, scope, wait = true, maxLength, testId }: { value: string; onChange(next: string): void; scope: string; wait?: boolean; /** The most characters the server searches by. */ maxLength?: number; testId: string }) {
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
    // From its base width it takes free space of the bar, up to a limit, so a longer hint is read whole.
    <div className="flex shrink-0 items-center gap-2 max-sm:min-h-10 sm:w-44 sm:max-w-96 sm:grow xl:w-56">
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
    </div>
  );
}
