import { useEffect, useState, type KeyboardEvent } from 'react';

/**
 * The controls of this tab share one `busy`, which also stands for a person who
 * may not change anything and for another control at work. A browser takes the
 * focus from a control that becomes `disabled`, so the ones that were pressed
 * (`start`) say `aria-disabled` instead until `busy` ends; their handlers
 * return early while `busy`.
 */
export function useOwnWork(busy: boolean) {
  const [started, setStarted] = useState(false);
  useEffect(() => {
    if (!busy) setStarted(false);
  }, [busy]);
  const working = busy && started;
  return {
    working,
    start: () => setStarted(true),
    /** For a button or a select. */
    state: { disabled: busy && !started, 'aria-disabled': working || undefined },
    /** For a text field. */
    fieldState: { disabled: busy && !started, readOnly: working },
  };
}

/** An Enter key that is held presses once, also when the work ends under it. */
export function ignoreHeldEnter(event: KeyboardEvent): void {
  if (event.key === 'Enter' && event.repeat) event.preventDefault();
}
