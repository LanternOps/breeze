import { act, render, renderHook } from '@testing-library/react';
import { useEffect } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hydrateFromServer, matchMediaAt } from '@/__tests__/hydrateFromServer';
import { useMediaQuery } from './useMediaQuery';

const original = window.matchMedia;
afterEach(() => {
  window.matchMedia = original;
});

const WIDE = '(min-width: 1024px)';

describe('useMediaQuery', () => {
  it('keeps the fallback when matchMedia is unavailable', () => {
    // @ts-expect-error simulate an environment without matchMedia
    window.matchMedia = undefined;
    expect(renderHook(() => useMediaQuery(WIDE)).result.current).toBe(false);
    expect(renderHook(() => useMediaQuery(WIDE, true)).result.current).toBe(true);
  });

  it('reflects matches and follows change events', () => {
    const mq = { matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() };
    window.matchMedia = vi.fn().mockReturnValue(mq);
    const { result, unmount } = renderHook(() => useMediaQuery(WIDE));
    expect(result.current).toBe(false);

    const [, listener] = mq.addEventListener.mock.calls[0]!;
    mq.matches = true;
    act(() => listener());
    expect(result.current).toBe(true);

    unmount();
    expect(mq.removeEventListener).toHaveBeenCalledWith('change', listener);
  });

  describe('the first render', () => {
    let rendered: boolean[];
    let effects: boolean[];
    function Probe({ fallback }: { fallback?: boolean }) {
      const wide = useMediaQuery(WIDE, fallback);
      rendered.push(wide);
      useEffect(() => { effects.push(wide); }, [wide]);
      return <p className={wide ? 'wide' : 'narrow'} />;
    }

    it.each([
      [1440, undefined, 'wide'],
      [390, true, 'narrow'],
    ])('hydrating at %i px (fallback %s): what the server drew first, then the real width', async (width, fallback, expected) => {
      rendered = [];
      effects = [];
      const page = await hydrateFromServer(<Probe fallback={fallback} />, width);
      // [0] is the server's own render.
      expect(rendered[1]).toBe(rendered[0]);
      expect(page.mismatches).toEqual([]);
      // An effect sees the fallback once, then the real width.
      expect(effects).toEqual([rendered[0], !rendered[0]]);
      expect(page.container.firstElementChild).toHaveClass(expected);
      page.unmount();
    });

    // What mounts after its data has loaded has no server HTML to agree with:
    // an effect must not run for a width the window does not have.
    it.each([
      [1440, undefined, true],
      [390, true, false],
    ])('mounting in the browser at %i px (fallback %s): the real width at once', (width, fallback, expected) => {
      rendered = [];
      effects = [];
      window.matchMedia = matchMediaAt(width);
      render(<Probe fallback={fallback} />);
      expect(new Set(rendered)).toEqual(new Set([expected]));
      expect(effects).toEqual([expected]);
    });
  });
});
