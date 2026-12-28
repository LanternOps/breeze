import { fireEvent, screen } from '@testing-library/react';

/**
 * An action of the alert's header, as the person finds it: the button in front,
 * else its entry under More, which this opens. Null when it is in neither.
 */
export function recordAction(name: string | RegExp): HTMLElement | null {
  const inFront = screen.queryByRole('button', { name });
  if (inFront) return inFront;
  const more = screen.queryByRole('button', { name: 'More actions' });
  if (!more) return null;
  if (!screen.queryByRole('menu')) fireEvent.click(more);
  return screen.queryByRole('menuitem', { name });
}
