import { beforeEach, vi } from 'vitest';

/** jsdom gives every element the width 0, which puts all tabs but one behind "More". This is a screen where they fit. */
beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1280);
});
