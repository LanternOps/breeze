import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import DeviceDetails, { tabFromHash } from './DeviceDetails';
import type { Device } from './deviceTypes';

const flags = vi.hoisted(() => ({ ENABLE_ENDPOINT_MESSAGING: true }));
vi.mock('../../lib/featureFlags', async (orig) => ({
  ...(await orig<typeof import('../../lib/featureFlags')>()),
  get ENABLE_ENDPOINT_MESSAGING() { return flags.ENABLE_ENDPOINT_MESSAGING; },
}));
const granted = vi.hoisted(() => new Set<string>());
vi.mock('../../lib/permissions', async (orig) => ({
  ...(await orig<typeof import('../../lib/permissions')>()),
  usePermissions: () => ({ permissions: [], can: (r: string, a: string) => granted.has(`${r}:${a}`) }),
}));
vi.mock('../extensions/ExtensionSlotHost', () => ({
  useExtensionSlotDescriptors: () => [],
  default: () => null,
}));
const fetchWithAuthMock = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../stores/auth')>();
  return { ...actual, fetchWithAuth: fetchWithAuthMock };
});

const device = {
  id: 'device-1', hostname: 'edge-01', os: 'windows', osVersion: '11', status: 'online',
  cpuPercent: 1, ramPercent: 1, uptimeSeconds: 1, lastSeen: '2026-02-09T10:00:00.000Z',
  orgId: 'org-1', orgName: 'Org', siteId: 'site-1', siteName: 'HQ', agentVersion: '999.0.0',
  pendingReboot: false, displayName: 'Edge 01',
} as Device;

beforeEach(() => {
  granted.clear();
  flags.ENABLE_ENDPOINT_MESSAGING = true;
  window.location.hash = '';
  fetchWithAuthMock.mockResolvedValue({ ok: false, status: 404, json: async () => ({}) } as Response);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  history.replaceState(null, '', '/');
});

describe('legacy chat links', () => {
  it.each(['chat', 'chat/abc'])('maps %s to Tickets', (hash) => {
    expect(tabFromHash(hash)).toBe('tickets');
  });

  it.each([
    ['#chat', '#tickets'],
    ['#chat/abc', '#tickets&chat=abc'],
    ['#chat/a%26b', '#tickets&chat=a%26b'],
  ])('replaces %s without losing navigation state', async (hash, expected) => {
    const state = { from: 'devices' };
    history.replaceState(state, '', '/devices/device-1?view=one' + hash);
    const replace = vi.spyOn(history, 'replaceState');
    render(<DeviceDetails device={device} />);
    await screen.findByTestId('device-tickets-error');
    expect(replace).toHaveBeenCalled();
    expect(history.state).toEqual(state);
    expect(location.pathname + location.search + location.hash).toBe('/devices/device-1?view=one' + expected);
  });

  it('opens the redirected transcript while the ticket list is still loading', async () => {
    granted.add('endpoint_messages:read');
    const conversation = { id: 'abc', deviceId: device.id, orgId: device.orgId, status: 'closed', hasText: true };
    fetchWithAuthMock.mockImplementation(async (url: string) => {
      if (url.startsWith('/tickets?deviceId=')) return new Promise(() => {});
      if (url === '/endpoint-messages/conversations?deviceId=device-1') {
        return { ok: true, json: async () => ({ conversations: [conversation] }) };
      }
      if (url === '/endpoint-messages/conversations/abc') {
        return { ok: true, json: async () => ({ conversation, messages: [{ id: 'm1', body: 'Past reply' }] }) };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    });
    history.replaceState(null, '', '#chat/abc');
    render(<DeviceDetails device={device} />);
    expect(await screen.findByText('Past reply')).toBeInTheDocument();
    expect(screen.getByTestId('device-tickets-loading')).toBeInTheDocument();
    expect(location.hash).toBe('#tickets&chat=abc');
  });

  it('omits Chat even with messaging enabled and send access', async () => {
    granted.add('endpoint_messages:send');
    render(<DeviceDetails device={device} />);
    fireEvent.click(await screen.findByRole('button', { name: /^more$/i }));
    expect(screen.getAllByRole('menuitem').map((m) => m.textContent)).not.toContain('Chat');
    expect(screen.queryByRole('tab', { name: 'Chat' })).toBeNull();
  });
});
