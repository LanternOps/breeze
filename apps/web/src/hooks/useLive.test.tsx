import { renderHook } from '@testing-library/react';
import { StrictMode } from 'react';
import { describe, expect, it } from 'vitest';
import { useLive } from './useLive';

describe('useLive', () => {
  it('is true from the first render until the component is gone', () => {
    const seen: boolean[] = [];
    const { result, unmount } = renderHook(() => {
      const live = useLive();
      seen.push(live.current);
      return live;
    });
    expect(seen).toEqual([true]);
    expect(result.current.current).toBe(true);
    unmount();
    expect(result.current.current).toBe(false);
  });

  it('is true after the second mount of strict mode', () => {
    const { result } = renderHook(() => useLive(), { wrapper: StrictMode });
    expect(result.current.current).toBe(true);
  });
});
