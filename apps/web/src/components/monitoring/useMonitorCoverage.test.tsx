import { renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useMonitorCoverage } from './useMonitorCoverage';

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', () => ({ fetchWithAuth, registerOrgIdProvider: vi.fn() }));

const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

beforeEach(() => { fetchWithAuth.mockReset(); });

describe('useMonitorCoverage', () => {
  it('does not go on with the former answer when a new read fails', async () => {
    fetchWithAuth.mockResolvedValueOnce(answer(200, { data: [{ orgId: 'o1', watched: 'yes' }] }));
    const { result, rerender } = renderHook(({ refreshToken }) => useMonitorCoverage({ refreshToken }), { initialProps: { refreshToken: 0 } });
    await waitFor(() => expect(result.current).toMatchObject({ state: 'ready', rows: [{ orgId: 'o1', watched: 'yes' }] }));

    fetchWithAuth.mockResolvedValueOnce(answer(500, { error: 'boom' }));
    rerender({ refreshToken: 1 });
    await waitFor(() => expect(result.current).toMatchObject({ state: 'failed', rows: [] }));

    fetchWithAuth.mockResolvedValueOnce(answer(200, { data: [{ orgId: 'o1', watched: 'no' }] }));
    rerender({ refreshToken: 2 });
    await waitFor(() => expect(result.current).toMatchObject({ state: 'ready', rows: [{ orgId: 'o1', watched: 'no' }] }));
  });
});
