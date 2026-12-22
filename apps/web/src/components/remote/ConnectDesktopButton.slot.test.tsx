import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import ConnectDesktopButton from './ConnectDesktopButton';
import { fetchWithAuth } from '../../stores/auth';
import { _resetToastQueueForTests } from '../shared/Toast';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
}));

vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [{ resource: 'remote', action: 'access' }], can: () => true }),
}));

const fetchMock = vi.mocked(fetchWithAuth);

const jsonRes = (body: unknown, ok = true): Response =>
  ({
    ok,
    status: ok ? 200 : 500,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(body),
  }) as unknown as Response;

const LOGIN_WINDOW_REFUSAL =
  'Remote Desktop is not available at the macOS login window (login_window): macOS blocks remote keyboard ' +
  'and mouse input until a user signs in. Use VNC Relay to sign in at the login window, then connect again.';

async function openRelayCard() {
  fetchMock.mockResolvedValueOnce(
    jsonRes({ desktopAccess: null, hasRemoteAccessLauncher: false, remoteAccessLaunchSkipReason: 'no_provider_configured' }),
  );
  fetchMock.mockResolvedValueOnce(jsonRes({ id: 'sess-1' }));
  fetchMock.mockResolvedValueOnce(jsonRes({ code: 'code-1' }));
  fetchMock.mockResolvedValueOnce(jsonRes({ status: 'failed', errorMessage: LOGIN_WINDOW_REFUSAL }));
  render(<ConnectDesktopButton deviceId="dev-1" remoteAccessPolicy={{ webrtcDesktop: true, vncRelay: true } as never} />);
  fireEvent.click(screen.getByRole('button', { name: /connect desktop/i }));
  return screen.findByRole('button', { name: /connect with VNC Relay/i }, { timeout: 3000 });
}

const tunnelCalls = () => fetchMock.mock.calls.filter(([p]) => /\/tunnels$/.test(p as string));

describe('ConnectDesktopButton VNC tunnel create and slots', () => {
  beforeEach(() => {
    _resetToastQueueForTests();
    fetchMock.mockReset();
  });

  it('with a slot URL, repeats the create once under that prefix', async () => {
    const vncButton = await openRelayCard();
    const before = fetchMock.mock.calls.length;
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'x', code: 'AGENT_ON_OTHER_SLOT', retryable: true, slotUrl: '/i/api-2' }), {
        status: 409,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    fetchMock.mockResolvedValueOnce(jsonRes({ id: 'tun-1' }));
    fetchMock.mockResolvedValueOnce(jsonRes({ code: 'vnc-code' }));
    fireEvent.click(vncButton);

    await waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(before + 3));
    expect(tunnelCalls().map(([p]) => p)).toEqual(['/tunnels', '/i/api-2/api/v1/tunnels']);
    expect(fetchMock.mock.calls[before + 2]![0]).toBe('/tunnels/tun-1/connect-code');
  });

  it('without one, issues the same requests as before', async () => {
    const vncButton = await openRelayCard();
    const before = fetchMock.mock.calls.length;
    fetchMock.mockResolvedValueOnce(jsonRes({ id: 'tun-1' }));
    fetchMock.mockResolvedValueOnce(jsonRes({ code: 'vnc-code' }));
    fireEvent.click(vncButton);

    await waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(before + 2));
    expect(fetchMock.mock.calls.slice(before, before + 2).map(([p, o]) => [p, (o as RequestInit).method])).toEqual([
      ['/tunnels', 'POST'],
      ['/tunnels/tun-1/connect-code', 'POST'],
    ]);
    expect(tunnelCalls()).toHaveLength(1);
  });
});
