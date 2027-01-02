import '@/lib/i18n';

import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { WebPage } from '@breeze/shared';

import { OpenPortsSection } from './OpenPortsSection';
import { ProxyConnectPopover } from './ProxyConnectPopover';

vi.mock('../../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: (select: (state: unknown) => unknown) => select({ user: { permissions: [{ resource: '*', action: '*' }] } }),
}));

const HTTP: WebPage = { port: 80, scheme: 'http', confirmed: true };
const HTTPS: WebPage = { port: 443, scheme: 'https', confirmed: true };
const PORT_80 = { port: 80, service: 'http' };
const PORT_443 = { port: 443, service: 'https' };
const proxy = {
  assetId: 'a1', assetIp: '10.0.0.5', lastSeenAt: null, timezone: 'UTC', suggestedBridgeDeviceId: 'dev-1',
  devices: [{ id: 'dev-1', name: 'Bridge', online: true }], devicesError: false, onRetryDevices: () => {}, onAnnounce: () => {},
};
const ui = (openPorts: { port: number; service: string }[], webPages: WebPage[]) => (
  <>
    <ProxyConnectPopover variant="other" {...proxy} />
    <OpenPortsSection openPorts={openPorts} webPages={webPages} expanded={false} onToggle={() => {}} {...proxy} />
  </>
);
const rows = () => screen.queryAllByTestId('network-detail-port-number').map((r) => r.textContent);
const openPanel = async (port: number) => {
  await userEvent.click(screen.getByTestId(`network-detail-port-proxy-${port}`));
  expect(screen.getByTestId(`network-detail-proxy-popover-${port}`)).toBeInTheDocument();
};

describe('OpenPortsSection: a refresh while a panel is open', () => {
  it.each([
    ['its page is gone', [PORT_80, PORT_443], [HTTP], ['80', '443']],
    ['its port is closed', [PORT_80], [HTTP], ['80']],
    ['other ports come before it', [{ port: 22, service: 'ssh' }, PORT_80, PORT_443], [HTTP], ['22', '80', '443']],
  ])('keeps the panel when %s, and then gives the focus to another page', async (_what, ports, pages, after) => {
    const { rerender } = render(ui([PORT_80, PORT_443], [HTTP, HTTPS]));
    await openPanel(443);
    rerender(ui(ports, pages));
    expect(screen.getByTestId('network-detail-proxy-popover-443')).toBeInTheDocument();
    expect(screen.getByTestId('proxy-popover-bridge-select')).toHaveFocus();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByTestId('network-detail-proxy-popover-443')).toBeNull();
    expect(screen.queryByTestId('network-detail-port-proxy-443')).toBeNull();
    expect(rows()).toEqual(after);
    expect(screen.getByTestId('network-detail-port-proxy-80')).toHaveFocus();
  });

  it('keeps the panel when no port is left, and then gives the focus to "Other port"', async () => {
    const { rerender } = render(ui([PORT_443], [HTTPS]));
    await openPanel(443);
    rerender(ui([], []));
    expect(screen.getByTestId('network-detail-proxy-popover-443')).toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    expect(rows()).toEqual([]);
    expect(screen.getByTestId('network-detail-other-port')).toHaveFocus();
  });

  it('gives the focus back to the button of the port when that is still there', async () => {
    const { rerender } = render(ui([PORT_80, PORT_443], [HTTP, HTTPS]));
    await openPanel(443);
    rerender(ui([{ port: 22, service: 'ssh' }, PORT_80, PORT_443], [HTTP, HTTPS]));
    await userEvent.keyboard('{Escape}');
    expect(screen.getByTestId('network-detail-port-proxy-443')).toHaveFocus();
  });
});
