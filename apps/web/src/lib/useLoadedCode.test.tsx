import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useLoadedCode } from './useLoadedCode';

const Part = () => null;
afterEach(() => vi.restoreAllMocks());

describe('useLoadedCode', () => {
  it('loads when it is needed, once, and keeps what it has', async () => {
    const load = vi.fn(async () => Part);
    const { result, rerender } = renderHook(({ needed }) => useLoadedCode(load, needed), { initialProps: { needed: false } });
    expect(load).not.toHaveBeenCalled();
    rerender({ needed: true });
    await waitFor(() => expect(result.current.code).toBe(Part));
    rerender({ needed: false });
    rerender({ needed: true });
    expect(result.current.code).toBe(Part);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('a load that failed is not repeated by itself, but by retry and by the next need', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const load = vi.fn<() => Promise<typeof Part>>().mockRejectedValue(new Error('gone'));
    const { result, rerender } = renderHook(({ needed }) => useLoadedCode(load, needed), { initialProps: { needed: true } });
    await waitFor(() => expect(result.current.failed).toBe(true));
    expect(load).toHaveBeenCalledTimes(1);

    act(() => result.current.retry());
    expect(result.current.failed).toBe(false);
    await waitFor(() => expect(result.current.failed).toBe(true));
    expect(load).toHaveBeenCalledTimes(2);

    rerender({ needed: false });
    load.mockResolvedValue(Part);
    rerender({ needed: true });
    await waitFor(() => expect(result.current.code).toBe(Part));
  });

  it('an answer that arrives after nobody needs it changes nothing', async () => {
    let arrive!: (part: typeof Part) => void;
    const load = vi.fn(() => new Promise<typeof Part>((resolve) => { arrive = resolve; }));
    const { result, rerender } = renderHook(({ needed }) => useLoadedCode(load, needed), { initialProps: { needed: true } });
    rerender({ needed: false });
    await act(async () => arrive(Part));
    expect(result.current).toMatchObject({ code: null, failed: false });
  });
});
