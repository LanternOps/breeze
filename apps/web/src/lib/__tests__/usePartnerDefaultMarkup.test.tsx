import { renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { usePartnerDefaultMarkup } from '../usePartnerDefaultMarkup';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));
const fetchMock = vi.mocked(fetchWithAuth);
const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

beforeEach(() => fetchMock.mockReset());

describe('usePartnerDefaultMarkup', () => {
  it.each([
    ['25.00', 25],
    [0, 0],
    [null, null],
  ])('reads %s as %s', async (stored, expected) => {
    fetchMock.mockResolvedValue(answer({ defaultMarkupPercent: stored }));
    const { result } = renderHook(() => usePartnerDefaultMarkup(true));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    await waitFor(() => expect(result.current).toEqual({ markupPct: expected, failed: false }));
  });

  it('reports a failed read and does not read while closed', async () => {
    fetchMock.mockResolvedValue(answer({}, 500));
    const { result, rerender } = renderHook(({ open }) => usePartnerDefaultMarkup(open), { initialProps: { open: false } });
    expect(fetchMock).not.toHaveBeenCalled();
    rerender({ open: true });
    await waitFor(() => expect(result.current).toEqual({ markupPct: null, failed: true }));
  });
});
