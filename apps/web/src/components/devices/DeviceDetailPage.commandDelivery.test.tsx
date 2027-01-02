import '@/lib/i18n';

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import DeviceDetailPage from './DeviceDetailPage';
import { COMMAND_QUEUED_EVENT } from './commandQueuedEvent';

/**
 * #5128 W2 — the single-command toast on the device detail page now reads
 * the dispatch core's own `delivery`/`deliverBy` fields off the POST
 * response, rather than the pre-request `device.status` snapshot. This is a
 * real behavior change: a device that reads 'online' in the UI (so the
 * Reboot button is enabled) can still come back `queued_offline` from the
 * server — a race the old status-based heuristic could not represent.
 */

const DEVICE_ID = '33333333-3333-3333-3333-333333333333';

const fetchWithAuthMock = vi.hoisted(() => vi.fn());
// A technician with every grant: the device record's actions are offered by
// permission (the device list's registry, #13852).
vi.mock('../../lib/permissions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/permissions')>()),
  usePermissions: () => ({ permissions: [], can: () => true }),
}));
vi.mock('../../stores/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../stores/auth')>();
  return { ...actual, fetchWithAuth: fetchWithAuthMock };
});

vi.mock('../extensions/ExtensionSlotHost', () => ({
  useExtensionSlotDescriptors: () => [],
  default: () => <div data-testid="extension-slot-host-stub" />,
}));

vi.mock('../../hooks/useEventStream', () => ({
  useEventStream: () => ({ subscribe: () => () => undefined }),
}));
vi.mock('@/stores/aiStore', () => ({
  useAiStore: (selector: (s: Record<string, unknown>) => unknown) =>
    selector({ setPageContext: () => undefined }),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

const showToastMock = vi.hoisted(() => vi.fn());
vi.mock('../shared/Toast', () => ({ showToast: showToastMock }));

const jsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 404): Response =>
  ({
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as Response;

function deviceResponse() {
  return jsonResponse({
    id: DEVICE_ID,
    hostname: 'ws-detail-01',
    osType: 'windows',
    osVersion: '11',
    status: 'online',
    orgId: 'org-1',
    siteId: 'site-1',
    agentVersion: '1.0.0',
    tags: [],
    recentMetrics: [],
  });
}

async function rebootFromDetailPage(commandResponse: unknown, status = 200) {
  fetchWithAuthMock.mockReset();
  showToastMock.mockReset();
  fetchWithAuthMock.mockImplementation((url: string, init?: RequestInit) => {
    if (url === `/devices/${DEVICE_ID}` && (!init || (init.method ?? 'GET') === 'GET')) {
      return Promise.resolve(deviceResponse());
    }
    if (url === `/devices/${DEVICE_ID}/commands` && init?.method === 'POST') {
      return Promise.resolve(jsonResponse(commandResponse, status < 400, status));
    }
    return Promise.resolve(jsonResponse({}, false, 404));
  });

  render(<DeviceDetailPage deviceId={DEVICE_ID} />);

  // The full (non-compact) action bar puts Reboot behind the "Power"
  // dropdown, not the "…" overflow menu.
  fireEvent.click(await screen.findByRole('button', { name: 'Power' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Reboot' }));
  // The dropdown item closes on click; the ConfirmDialog's "Reboot" button
  // is the only one left once it does.
  fireEvent.click(await screen.findByRole('button', { name: 'Reboot' }));

  await waitFor(() => expect(showToastMock).toHaveBeenCalled());
  return showToastMock.mock.calls.map((c) => c[0]);
}

describe('DeviceDetailPage single-command toast reads delivery, not device.status (#5128 W2)', () => {
  beforeEach(() => {
    fetchWithAuthMock.mockReset();
    showToastMock.mockReset();
  });

  it('reports "sent" when the server delivered the command', async () => {
    const toasts = await rebootFromDetailPage({
      id: 'cmd-1',
      deviceId: DEVICE_ID,
      type: 'reboot',
      status: 'sent',
      createdAt: '2026-09-01T00:00:00.000Z',
      delivery: 'delivered',
      deliverBy: null,
    });

    const success = toasts.find((t) => t.type === 'success');
    expect(success?.message).toMatch(/reboot: command sent to ws-detail-01/i);
  });

  it('reports the runs-when-online copy — even though the UI showed the device online — when the server queued it offline', async () => {
    const toasts = await rebootFromDetailPage({
      id: 'cmd-1',
      deviceId: DEVICE_ID,
      type: 'reboot',
      status: 'pending',
      createdAt: '2026-09-01T00:00:00.000Z',
      delivery: 'queued_offline',
      deliverBy: '2026-09-08T00:00:00.000Z',
    });

    const success = toasts.find((t) => t.type === 'success');
    expect(success?.message).toMatch(/runs when the device is online/i);
    expect(success?.message).not.toMatch(/command sent/i);
  });

  // #5128 W2 regression: 'queued_live' means the device IS online — only the
  // immediate socket push missed, and the next heartbeat (seconds away)
  // claims it. A `!== 'delivered'` check would misreport an online device as
  // offline.
  it('reports "sent" (not "runs when online") for queued_live — the device is online, only the immediate push missed', async () => {
    const toasts = await rebootFromDetailPage({
      id: 'cmd-1',
      deviceId: DEVICE_ID,
      type: 'reboot',
      status: 'pending',
      createdAt: '2026-09-01T00:00:00.000Z',
      delivery: 'queued_live',
      deliverBy: null,
    });

    const success = toasts.find((t) => t.type === 'success');
    expect(success?.message).toMatch(/reboot: command sent to ws-detail-01/i);
    expect(success?.message).not.toMatch(/runs when the device is online/i);
  });

  it.each([['queued_offline', 1], ['queued_live', 0], ['delivered', 0], ['cancelled', 0]])(
    'tells Queued actions of a command that waits: %s, %i time(s)', async (delivery, times) => {
      const heard = vi.fn();
      const listen = (event: Event) => heard((event as CustomEvent).detail);
      window.addEventListener(COMMAND_QUEUED_EVENT, listen);
      await rebootFromDetailPage({ id: 'cmd-1', deviceId: DEVICE_ID, type: 'reboot', delivery, deliverBy: null });
      window.removeEventListener(COMMAND_QUEUED_EVENT, listen);
      expect(heard).toHaveBeenCalledTimes(times);
      if (times > 0) expect(heard).toHaveBeenCalledWith({ deviceId: DEVICE_ID });
    },
  );

  it('says that a reboot is already waiting and where to cancel it, and Queued actions reads again', async () => {
    const heard = vi.fn();
    window.addEventListener(COMMAND_QUEUED_EVENT, heard);
    const toasts = await rebootFromDetailPage(
      { error: 'A reboot is already waiting for this device', code: 'ALREADY_PENDING', commandId: 'cmd-waiting' }, 409,
    );
    window.removeEventListener(COMMAND_QUEUED_EVENT, heard);
    expect(toasts).toEqual([{
      type: 'warning',
      message: "A reboot is already waiting for ws-detail-01. You can cancel it under Queued actions on the device's Overview tab.",
    }]);
    expect(heard).toHaveBeenCalledTimes(1);
  });

  it('omits the expiry clause when a queued_offline result carries no deliverBy', async () => {
    const toasts = await rebootFromDetailPage({
      id: 'cmd-1',
      deviceId: DEVICE_ID,
      type: 'reboot',
      status: 'pending',
      createdAt: '2026-09-01T00:00:00.000Z',
      delivery: 'queued_offline',
      deliverBy: null,
    });

    const success = toasts.find((t) => t.type === 'success');
    expect(success?.message).toBe('Reboot queued for ws-detail-01. Runs when the device is online');
  });

  it('reports an ERROR toast with the reason — never "sent" — when the server cancelled the command before delivery', async () => {
    const toasts = await rebootFromDetailPage({
      id: 'cmd-1',
      deviceId: DEVICE_ID,
      type: 'reboot',
      status: 'cancelled',
      createdAt: '2026-09-01T00:00:00.000Z',
      delivery: 'cancelled',
      cancelReason: 'requester_inactive',
      deliverBy: null,
    });

    expect(toasts.find((t) => t.type === 'success')).toBeUndefined();
    const error = toasts.find((t) => t.type === 'error');
    expect(error?.message).toMatch(/not sent to ws-detail-01/i);
    expect(error?.message).toContain('requester_inactive');
  });
});

// #13204: the detail page has no restart confirm of its own; DeviceActions
// asks, and the page forwards the answer to the request builder. Read the
// POST body the real builder sends.
describe('DeviceDetailPage forwards "Don\'t suspend BitLocker this time" to the restart request (#13204)', () => {
  function commandBodies(): Array<Record<string, unknown>> {
    return fetchWithAuthMock.mock.calls
      .filter(([url, init]) => url === `/devices/${DEVICE_ID}/commands` && (init as RequestInit | undefined)?.method === 'POST')
      .map(([, init]) => JSON.parse(String((init as RequestInit).body)));
  }

  async function openRestart(item: string) {
    fetchWithAuthMock.mockReset();
    showToastMock.mockReset();
    fetchWithAuthMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url === `/devices/${DEVICE_ID}` && (!init || (init.method ?? 'GET') === 'GET')) {
        return Promise.resolve(deviceResponse());
      }
      if (url === `/devices/${DEVICE_ID}/commands` && init?.method === 'POST') {
        return Promise.resolve(jsonResponse({ id: 'cmd-1', delivery: 'delivered', deliverBy: null }));
      }
      return Promise.resolve(jsonResponse({}, false, 404));
    });
    render(<DeviceDetailPage deviceId={DEVICE_ID} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Power' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: item }));
  }

  it.each([
    ['Reboot', 'Reboot', 'reboot'],
    ['Reboot in safe mode', 'Reboot to Safe Mode', 'reboot_safe_mode'],
  ])('%s with the box ticked sends bitLockerChoice none at the top level', async (item, confirm, type) => {
    await openRestart(item);
    fireEvent.click(await screen.findByTestId('restart-bitlocker-none'));
    fireEvent.click(await screen.findByRole('button', { name: confirm }));
    await waitFor(() => expect(commandBodies()).toHaveLength(1));
    expect(commandBodies()[0]).toEqual({ type, bitLockerChoice: 'none' });
  });

  it('Reboot with the box unticked sends no bitLockerChoice', async () => {
    await openRestart('Reboot');
    expect(await screen.findByTestId('restart-bitlocker-none')).not.toBeChecked();
    fireEvent.click(await screen.findByRole('button', { name: 'Reboot' }));
    await waitFor(() => expect(commandBodies()).toHaveLength(1));
    expect(commandBodies()[0]).toEqual({ type: 'reboot' });
  });
});
