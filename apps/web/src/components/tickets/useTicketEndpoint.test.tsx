import { act, render, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { useTicketEndpoint, type TicketEndpoint } from './useTicketEndpoint';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown): Response =>
  ({ ok: true, status: 200, json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const device = (id: string, hostname: string) => ({
  id, hostname, displayName: null, status: 'online', osType: 'windows', osVersion: '11',
  lastSeenAt: new Date().toISOString(), lastUser: null, uptimeSeconds: 60, pendingReboot: false,
  desktopAccess: null, isHeadless: false, remoteAccessPolicy: null, helperLifecycleMode: null,
});

// Every render's answer, tagged with the device id it was asked about.
const renders: Array<{ deviceId: string | null; endpoint: TicketEndpoint }> = [];
function Probe({ deviceId }: { deviceId: string | null }) {
  const endpoint = useTicketEndpoint(deviceId, true);
  renders.push({ deviceId, endpoint });
  return null;
}

beforeEach(() => {
  vi.clearAllMocks();
  renders.length = 0;
});

describe('useTicketEndpoint', () => {
  // j/k from ticket A to ticket B: B's endpoint panel must never paint A's
  // device, signed-in user or alerts, not even for the first frame.
  it('never answers for another device: a new device id reads as loading until its own state lands', async () => {
    let releaseB!: () => void;
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/devices/dev-a') return json(device('dev-a', 'a-host'));
      if (url === '/devices/dev-b') return new Promise<Response>((resolve) => { releaseB = () => resolve(json(device('dev-b', 'b-host'))); });
      if (url.endsWith('/sessions/active')) return json({ data: { activeUsers: [] } });
      if (url.includes('/alerts')) return json({ data: [{ id: 'al-1', title: 'Disk full', severity: 'high' }] });
      return json({});
    });

    const { rerender } = render(<Probe deviceId="dev-a" />);
    await waitFor(() => expect(renders.at(-1)?.endpoint.alerts).toEqual([{ id: 'al-1', title: 'Disk full', severity: 'high' }]));

    rerender(<Probe deviceId="dev-b" />);
    const forB = renders.filter((r) => r.deviceId === 'dev-b');
    expect(forB.length).toBeGreaterThan(0);
    for (const r of forB) {
      expect(r.endpoint.state).toEqual({ kind: 'loading' });
      expect(r.endpoint.session).toBeNull();
      expect(r.endpoint.alerts).toBeNull();
    }

    releaseB();
    await waitFor(() => {
      const last = renders.at(-1)!.endpoint.state;
      expect(last.kind === 'ready' && last.device.id).toBe('dev-b');
    });
  });

  // An action on A's device can answer when B is on screen already.
  it('ignores what the ticket before still asks of its device', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/devices/dev-a') return json(device('dev-a', 'a-host'));
      if (url === '/devices/dev-b') return json(device('dev-b', 'b-host'));
      if (url.endsWith('/sessions/active')) return json({ data: { activeUsers: [] } });
      return json({ data: [{ id: `al-${url.includes('dev-a') ? 'a' : 'b'}`, title: 'Disk full', severity: 'high' }] });
    });
    const { rerender } = render(<Probe deviceId="dev-a" />);
    await waitFor(() => expect(renders.at(-1)?.endpoint.alerts).toHaveLength(1));
    const old = renders.at(-1)!.endpoint;
    rerender(<Probe deviceId="dev-b" />);
    await waitFor(() => expect((renders.at(-1)?.endpoint.alerts as Array<{ id: string }> | null)?.[0]?.id).toBe('al-b'));
    fetchMock.mockClear();
    await act(async () => {
      old.patchAlert!('al-b', 'resolved');
      await Promise.all([old.refreshDevice!(), old.refreshAlerts!()]);
    });
    expect(fetchMock).not.toHaveBeenCalled();
    const { state, alerts } = renders.at(-1)!.endpoint;
    expect(state.kind === 'ready' && state.device.id).toBe('dev-b');
    expect(alerts).toEqual([{ id: 'al-b', title: 'Disk full', severity: 'high' }]);
  });
});
