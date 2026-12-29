import type { KeyboardEvent } from 'react';

/**
 * Enter in a field that is not in a form of its own: it confirms, as the button
 * beside it does, and never sends a form around it. While the button would be
 * disabled (`allowed` false) it does nothing.
 */
export function submitOnEnter(allowed: boolean, submit: () => void): (event: KeyboardEvent<HTMLInputElement>) => void {
  return (event) => {
    if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
    event.preventDefault();
    if (allowed) submit();
  };
}
