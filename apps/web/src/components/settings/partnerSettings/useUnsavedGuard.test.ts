import { renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useUnsavedGuard } from './useUnsavedGuard';

const MESSAGE = 'You have unsaved changes. Leave and discard them?';

// Clicks a link the way a user does. The bubble-phase listener stands in for
// Astro's ClientRouter, which skips a click that is already cancelled and
// otherwise takes it over. Returns whether the navigation would go ahead.
function clickLink(
  href: string,
  init: MouseEventInit = {},
  attrs: Record<string, string> = {},
  extraHandler?: (e: Event) => void,
): boolean {
  const link = document.createElement('a');
  link.setAttribute('href', href);
  for (const [name, value] of Object.entries(attrs)) link.setAttribute(name, value);
  document.body.append(link);
  let navigates = false;
  const router = (e: Event) => {
    navigates = !e.defaultPrevented;
    e.preventDefault();
  };
  document.addEventListener('click', router);
  if (extraHandler) document.addEventListener('click', extraHandler);
  link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ...init }));
  document.removeEventListener('click', router);
  if (extraHandler) document.removeEventListener('click', extraHandler);
  link.remove();
  return navigates;
}

function isBlocked(type: 'beforeunload' | 'astro:before-preparation'): boolean {
  const e = new Event(type, { cancelable: true });
  (type === 'beforeunload' ? window : document).dispatchEvent(e);
  return e.defaultPrevented;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('useUnsavedGuard (#12622)', () => {
  it('Cancel on a link click keeps the user on the page, asked once', () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    renderHook(() => useUnsavedGuard(true, MESSAGE));
    expect(clickLink('/devices')).toBe(false);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(confirm).toHaveBeenCalledWith(MESSAGE);
  });

  it('Leave on a link click navigates with no second prompt', () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    renderHook(() => useUnsavedGuard(true, MESSAGE));
    expect(clickLink('/devices')).toBe(true);
    expect(isBlocked('astro:before-preparation')).toBe(false);
    expect(isBlocked('beforeunload')).toBe(false);
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it('does not ask on a clean page, for an in-page anchor, or for a link that opens elsewhere', () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const { rerender } = renderHook(({ dirty }) => useUnsavedGuard(dirty, MESSAGE), { initialProps: { dirty: false } });
    expect(clickLink('/devices')).toBe(true);
    rerender({ dirty: true });
    expect(clickLink('#patch')).toBe(true);
    expect(clickLink('#')).toBe(true);
    expect(clickLink('/devices', { ctrlKey: true })).toBe(true);
    expect(clickLink('/devices', {}, { target: '_blank' })).toBe(true);
    expect(clickLink('/export.csv', {}, { download: '' })).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
  });

  it('still guards navigations that are not link clicks', () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    renderHook(() => useUnsavedGuard(true, MESSAGE));
    expect(isBlocked('beforeunload')).toBe(true);
    expect(isBlocked('astro:before-preparation')).toBe(true);
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  describe('leaving flag is cleared when no navigation follows (#12750)', () => {
    // Each case confirms Leave on a click that never reaches a navigation, then
    // a real navigation attempt must prompt again.
    const cases: Array<[string, () => void]> = [
      ['a handler cancels the click after Leave', () => {
        clickLink('/devices', {}, {}, (e) => e.preventDefault());
      }],
      ['a link whose scheme does not navigate (mailto:)', () => {
        clickLink('mailto:help@example.com');
      }],
    ];
    for (const [name, act] of cases) {
      it(`prompts again after: ${name}`, () => {
        vi.useFakeTimers();
        const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
        renderHook(() => useUnsavedGuard(true, MESSAGE));
        act();
        expect(confirm).toHaveBeenCalledTimes(1);
        vi.advanceTimersByTime(5000);
        confirm.mockReturnValue(false);
        expect(isBlocked('astro:before-preparation')).toBe(true);
        expect(isBlocked('beforeunload')).toBe(true);
        expect(clickLink('/devices')).toBe(false);
      });
    }

    it('a new-tab, download or in-page anchor click never arms the flag', () => {
      const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
      renderHook(() => useUnsavedGuard(true, MESSAGE));
      clickLink('/devices', {}, { target: '_blank' });
      clickLink('/export.csv', {}, { download: '' });
      clickLink('#patch');
      expect(confirm).not.toHaveBeenCalled();
      expect(isBlocked('beforeunload')).toBe(true);
    });

    it('Leave still suppresses the prompt for the navigation that follows', () => {
      vi.useFakeTimers();
      vi.spyOn(window, 'confirm').mockReturnValue(true);
      renderHook(() => useUnsavedGuard(true, MESSAGE));
      expect(clickLink('/devices')).toBe(true);
      vi.advanceTimersByTime(50);
      expect(isBlocked('astro:before-preparation')).toBe(false);
      expect(isBlocked('beforeunload')).toBe(false);
    });

    it('stays armed once Astro has started the navigation, however slow its fallback is', () => {
      vi.useFakeTimers();
      vi.spyOn(window, 'confirm').mockReturnValue(true);
      renderHook(() => useUnsavedGuard(true, MESSAGE));
      expect(clickLink('/devices')).toBe(true);
      expect(isBlocked('astro:before-preparation')).toBe(false);
      vi.advanceTimersByTime(30_000);
      expect(isBlocked('beforeunload')).toBe(false);
    });

    it('expires at the grace boundary when no navigation starts', () => {
      vi.useFakeTimers();
      vi.spyOn(window, 'confirm').mockReturnValue(true);
      renderHook(() => useUnsavedGuard(true, MESSAGE));
      clickLink('/devices', {}, {}, (e) => e.preventDefault());
      vi.advanceTimersByTime(999);
      expect(isBlocked('beforeunload')).toBe(false);
      vi.advanceTimersByTime(2);
      expect(isBlocked('beforeunload')).toBe(true);
    });

    it('clears its timer on unmount', () => {
      vi.useFakeTimers();
      vi.spyOn(window, 'confirm').mockReturnValue(true);
      const { unmount } = renderHook(() => useUnsavedGuard(true, MESSAGE));
      clickLink('/devices', {}, {}, (e) => e.preventDefault());
      unmount();
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  describe('browser Back and Forward', () => {
    // Stands in for Astro's router: it takes every popstate that reaches it.
    const router = vi.fn();
    const settled = () => new Promise((done) => setTimeout(done, 50));

    beforeEach(() => {
      router.mockReset();
      window.addEventListener('popstate', router);
      history.pushState({ index: 1 }, '', '/list');
      history.pushState({ index: 2 }, '', '/new');
    });
    afterEach(() => window.removeEventListener('popstate', router));

    it('Cancel asks once and leaves the page and its address as they were', async () => {
      const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
      renderHook(() => useUnsavedGuard(true, MESSAGE));
      history.back();
      await settled();
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(router).not.toHaveBeenCalled();
      expect(location.pathname).toBe('/new');
      expect(history.state).toEqual({ index: 2 });
      // A second Back asks again.
      history.back();
      await settled();
      expect(confirm).toHaveBeenCalledTimes(2);
      expect(location.pathname).toBe('/new');
    });

    it('Leave goes back, asked once', async () => {
      const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
      renderHook(() => useUnsavedGuard(true, MESSAGE));
      history.back();
      await settled();
      expect(router).toHaveBeenCalledTimes(1);
      expect(location.pathname).toBe('/list');
      expect(isBlocked('astro:before-preparation')).toBe(false);
      expect(isBlocked('beforeunload')).toBe(false);
      expect(confirm).toHaveBeenCalledTimes(1);
    });

    it('puts the address back when the entry has no number of its own', async () => {
      history.replaceState(null, '', '/new#patch');
      vi.spyOn(window, 'confirm').mockReturnValue(false);
      renderHook(() => useUnsavedGuard(true, MESSAGE));
      history.back();
      await settled();
      expect(location.pathname + location.hash).toBe('/new#patch');
      expect(router).not.toHaveBeenCalled();
    });

    it('does not ask for a step inside the page or on a clean page', async () => {
      const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
      const { rerender } = renderHook(({ dirty }) => useUnsavedGuard(dirty, MESSAGE), { initialProps: { dirty: true } });
      location.hash = 'patch';
      await settled();
      history.back();
      await settled();
      expect(location.pathname + location.hash).toBe('/new');
      rerender({ dirty: false });
      history.back();
      await settled();
      expect(location.pathname).toBe('/list');
      expect(confirm).not.toHaveBeenCalled();
    });
  });
});
