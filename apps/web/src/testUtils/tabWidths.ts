import { afterEach, beforeEach } from 'vitest';

/** jsdom has no layout, so `OverflowTabs` puts every tab but one under "More". This gives its strip room for all of them. */
export function giveTabsRoom(): void {
  beforeEach(() => {
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 1280 });
  });
  afterEach(() => {
    // The own property goes; the one on Element.prototype answers again.
    delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
  });
}
