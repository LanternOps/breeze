import { useEffect, useRef, type RefObject } from 'react';

/**
 * Keeps keyboard focus when a row's switch takes the row out of the list. The
 * table hands focus on itself; the phone cards, and a list with no row left,
 * do not. Returns what to call when the switch of a row is pressed.
 * `fallbacks` are the test ids of what takes focus when no row and no Clear can.
 *
 * `testId` is the list's: the switches are `<testId>-enabled-<row id>`.
 */
export function useSwitchFocus(root: RefObject<HTMLElement | null>, testId: string, rows: unknown, fallbacks: readonly string[] = []): (rowId: string) => void {
  const pressed = useRef<{ el: HTMLElement; next: HTMLElement[] } | null>(null);

  useEffect(() => {
    const held = pressed.current;
    if (!held) return;
    // A read that began before the write: the row is still there, and so is focus.
    if (document.activeElement === held.el) return;
    pressed.current = null;
    // Focus is where the user, or the table, put it.
    if (held.el.isConnected || (document.activeElement && document.activeElement !== document.body)) return;
    const next = held.next.find((el) => el.isConnected && !el.matches(':disabled'));
    // Clear when no row is left; else (the last page went with its only row) the bar's own button.
    const others = [`${testId}-state-clear-filters`, ...fallbacks].map((id) => root.current?.querySelector<HTMLElement>(`[data-testid="${id}"]`));
    (next ?? others.find(Boolean))?.focus();
    // Only a read changes the rows.
  }, [rows]);

  return (rowId) => {
    const el = document.activeElement;
    pressed.current = null;
    if (!(el instanceof HTMLElement) || el.dataset.testid !== `${testId}-enabled-${rowId}`) return;
    const part = el.closest(`[data-testid="${testId}-cards"]`) ?? root.current;
    const switches = Array.from(part?.querySelectorAll<HTMLElement>(`[data-testid^="${testId}-enabled-"]`) ?? []);
    const at = switches.indexOf(el);
    pressed.current = { el, next: [...switches.slice(at + 1), ...switches.slice(0, at).reverse()] };
  };
}
