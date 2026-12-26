import { useEffect, useRef, type RefObject } from 'react';

/**
 * Keeps keyboard focus when a row's switch is busy, and when it takes the row
 * out of the list. The table hands focus on itself; the phone cards, and a list
 * with no row left or with an error in its place, do not. Returns what to call
 * when the switch of a row is pressed. `drawn` is what decides the rows and
 * their switches: focus is looked after when one of them changes. `fallbacks`
 * are the test ids of what takes focus when no row, no Retry and no Clear can.
 *
 * `testId` is the list's: the switches are `<testId>-enabled-<row id>`.
 */
export function useSwitchFocus(root: RefObject<HTMLElement | null>, testId: string, drawn: readonly [rows: unknown, error: unknown, busy: unknown], fallbacks: readonly string[] = []): (rowId: string) => void {
  const pressed = useRef<{ el: HTMLElement; next: HTMLElement[] } | null>(null);

  useEffect(() => {
    const held = pressed.current;
    if (!held) return;
    // A read that began before the write: the row is still there, and so is focus.
    if (document.activeElement === held.el) return;
    // Focus is where the user, or the table, put it.
    if (document.activeElement && document.activeElement !== document.body) {
      pressed.current = null;
      return;
    }
    if (held.el.isConnected) {
      // A disabled button has no focus in a browser: it gets it back once it can be pressed again.
      if (!held.el.matches(':disabled')) held.el.focus();
      return;
    }
    pressed.current = null;
    const next = held.next.find((el) => el.isConnected && !el.matches(':disabled'));
    // Retry when the read failed, Clear when no row is left; else (the last page went with its only row) the bar's own button.
    const others = [`${testId}-state-retry`, `${testId}-state-clear-filters`, ...fallbacks].map((id) => root.current?.querySelector<HTMLElement>(`[data-testid="${id}"]`));
    (next ?? others.find(Boolean))?.focus();
  }, [...drawn]);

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
