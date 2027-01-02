/**
 * Is the keyboard focus nowhere useful: on the page body, or on something that
 * went away or is hidden? Then a view that just changed may take it.
 */
export function focusLost(): boolean {
  const active = document.activeElement as HTMLElement | null;
  return !active || active === document.body || !active.isConnected || active.getClientRects().length === 0;
}
