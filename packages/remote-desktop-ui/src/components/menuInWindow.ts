const GAP_PX = 8;

/**
 * `ref` of an open menu: the bar wraps, so its buttons can be at any place, and
 * in a small window the menu would go over the edge. It moves sideways into the
 * window, and scrolls when it is too high.
 */
export function keepInWindow(menu: HTMLElement | null): void {
  if (!menu) return;
  const { left, right, top } = menu.getBoundingClientRect();
  const over = right - (window.innerWidth - GAP_PX);
  const shift = over > 0 ? -over : Math.max(0, GAP_PX - left);
  menu.style.translate = `${shift}px 0`;
  menu.style.maxHeight = `${window.innerHeight - top - GAP_PX}px`;
  menu.style.overflowY = 'auto';
}
