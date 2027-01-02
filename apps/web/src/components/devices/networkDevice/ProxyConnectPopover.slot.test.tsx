import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ProxyConnectPopover } from './ProxyConnectPopover';
import { fetchWithAuth } from '../../../stores/auth';

vi.mock('../../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: (select: (state: unknown) => unknown) => select({ user: { permissions: [{ resource: '*', action: '*' }] } }),
}));

vi.mock('../../shared/Toast', () => ({
  showToast: vi.fn(),
}));

const fetchMock = vi.mocked(fetchWithAuth);

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

async function connect() {
  vi.spyOn(window, 'open').mockReturnValue({} as Window);
  render(
    <ProxyConnectPopover
      assetId="asset-1"
      assetIp="10.0.0.5"
      port={80}
      suggestedBridgeDeviceId="dev-1"
      devices={[{ id: 'dev-1', name: 'Bridge', online: true }]}
      devicesError={false}
      onRetryDevices={() => {}}
      onAnnounce={() => {}}
    />,
  );
  fireEvent.click(screen.getByTestId('network-detail-port-proxy-80'));
  fireEvent.click(await screen.findByTestId('proxy-popover-connect'));
  await waitFor(() => expect(window.open).toHaveBeenCalled());
}

describe('ProxyConnectPopover slots', () => {
  beforeEach(() => {
    fetchMock.mockReset();
  });

  it('with a slot URL, repeats proxy-connect once under that prefix', async () => {
    fetchMock
      .mockResolvedValueOnce(json(409, { error: 'x', code: 'AGENT_ON_OTHER_SLOT', retryable: true, slotUrl: '/i/api-2' }))
      .mockResolvedValueOnce(json(200, { tunnel: { id: 'tun-1' } }));
    await connect();
    expect(fetchMock.mock.calls.map(([u]) => u)).toEqual([
      '/tunnels/proxy-connect',
      '/i/api-2/api/v1/tunnels/proxy-connect',
    ]);
    expect(fetchMock.mock.calls[1]![1]).toBe(fetchMock.mock.calls[0]![1]);
  });

  it('without one, issues the same request as before', async () => {
    fetchMock.mockResolvedValueOnce(json(200, { tunnel: { id: 'tun-1' } }));
    await connect();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('/tunnels/proxy-connect');
    expect(init).toMatchObject({ method: 'POST' });
    expect(JSON.parse(String((init as RequestInit).body))).toEqual({
      deviceId: 'dev-1',
      discoveredAssetId: 'asset-1',
      port: 80,
      scheme: 'http',
      skipTlsVerify: false,
    });
  });
});
