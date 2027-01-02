import { fireEvent, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { useChartWidth } from './usePrinting';

describe('useChartWidth', () => {
  it('is that of a sheet while the browser prints, and that of the card before and after', () => {
    const { result } = renderHook(() => useChartWidth());
    expect(result.current).toBe('100%');
    fireEvent(window, new Event('beforeprint'));
    expect(result.current).toBe(620);
    fireEvent(window, new Event('afterprint'));
    expect(result.current).toBe('100%');
  });
});
