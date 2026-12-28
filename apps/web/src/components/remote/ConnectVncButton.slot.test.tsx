import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import ConnectVncButton from './ConnectVncButton';
import { fetchWithAuth } from '@/stores/auth';

vi.mock('@/stores/auth', () => ({
  fetchWithAuth: vi.fn(),
}));

const fetchMock = vi.mocked(fetchWithAuth);

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

async function clickConnect() {
  render(<ConnectVncButton deviceId="dev-1" iconOnly />);
  fireEvent.click(screen.getByRole('button'));
  await waitFor(() =>
    expect(fetchMock.mock.calls.some(([u]) => /\/tunnels\/tun-1\/connect-code$/.test(u as string))).toBe(true),
  );
}

describe('ConnectVncButton slots', () => {
  beforeEach(() => {
    fetchMock.mockReset();
  });

  it('with a slot URL, repeats the tunnel create once under that prefix', async () => {
    fetchMock
      .mockResolvedValueOnce(json(409, { error: 'x', code: 'AGENT_ON_OTHER_SLOT', retryable: true, slotUrl: '/i/api-2' }))
      .mockResolvedValueOnce(json(201, { id: 'tun-1' }))
      .mockResolvedValue(json(200, { code: 'c', status: 'connected' }));
    await clickConnect();
    expect(fetchMock.mock.calls.slice(0, 3).map(([u]) => u)).toEqual([
      '/tunnels',
      '/i/api-2/api/v1/tunnels',
      '/tunnels/tun-1/connect-code',
    ]);
  });

  it('without one, issues the same requests as before', async () => {
    fetchMock
      .mockResolvedValueOnce(json(201, { id: 'tun-1' }))
      .mockResolvedValue(json(200, { code: 'c', status: 'connected' }));
    await clickConnect();
    expect(fetchMock.mock.calls.slice(0, 2).map(([u, o]) => [u, (o as RequestInit).method])).toEqual([
      ['/tunnels', 'POST'],
      ['/tunnels/tun-1/connect-code', 'POST'],
    ]);
    expect(fetchMock.mock.calls.filter(([u]) => u === '/tunnels')).toHaveLength(1);
  });
});
