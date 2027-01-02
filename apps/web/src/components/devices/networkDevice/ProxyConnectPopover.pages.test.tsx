import '@/lib/i18n';

import type { ComponentProps } from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WebPage } from '@breeze/shared';

import { ProxyConnectPopover } from './ProxyConnectPopover';
import { fetchWithAuth } from '../../../stores/auth';

vi.mock('../../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: (select: (state: unknown) => unknown) => select({ user: { permissions: [{ resource: '*', action: '*' }] } }),
}));
vi.mock('../../shared/Toast', () => ({ showToast: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);
const HTTPS: WebPage = { port: 443, scheme: 'https', tls: 'trusted', confirmed: true };
const NOT_VERIFIED: WebPage = { port: 8080, scheme: 'https', tls: 'untrusted', confirmed: true };
const UNCHECKED: WebPage = { port: 80, scheme: 'http', confirmed: false };

const ui = (props: Partial<ComponentProps<typeof ProxyConnectPopover>>) => (
  <ProxyConnectPopover
    variant="header"
    assetId="a1"
    assetIp="10.0.0.5"
    suggestedBridgeDeviceId="dev-1"
    devices={[{ id: 'dev-1', name: 'Bridge', online: true }]}
    devicesError={false}
    onRetryDevices={() => {}}
    onAnnounce={() => {}}
    {...props}
  />
);
const open = async (props: Partial<ComponentProps<typeof ProxyConnectPopover>>) => {
  const view = render(ui(props));
  await userEvent.click(screen.getByTestId(props.variant === 'other' ? 'network-detail-other-port' : 'network-detail-open-web-ui'));
  return view;
};
const sent = () => JSON.parse(String((fetchMock.mock.calls[0]![1] as RequestInit).body));
const connect = async () => {
  await userEvent.click(screen.getByTestId('proxy-popover-connect'));
  await waitFor(() => expect(window.open).toHaveBeenCalled());
};

beforeEach(() => {
  vi.spyOn(window, 'open').mockReset().mockReturnValue({} as Window);
  fetchMock.mockReset().mockResolvedValue(new Response(JSON.stringify({ tunnel: { id: 'tun-1' } }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
});

describe('ProxyConnectPopover: found pages', () => {
  it('shows a single page as text, with no field for a port or a protocol, and starts at the agent', async () => {
    await open({ pages: [HTTPS] });
    expect(screen.getByTestId('proxy-popover-page')).toHaveTextContent('443 · HTTPS');
    expect(screen.queryByTestId('proxy-popover-page-select')).toBeNull();
    expect(screen.queryByTestId('proxy-popover-port')).toBeNull();
    expect(screen.queryByTestId('proxy-popover-scheme-select')).toBeNull();
    expect(screen.queryByTestId('proxy-popover-not-checked')).toBeNull();
    expect(screen.queryByTestId('proxy-popover-not-verified')).toBeNull();
    expect(screen.getByTestId('proxy-popover-bridge-select')).toHaveFocus();
  });

  it('lets a person choose among the pages, port and scheme together, and connects to the chosen one', async () => {
    await open({ pages: [HTTPS, NOT_VERIFIED, UNCHECKED] });
    const select = screen.getByLabelText('Port');
    expect(select).toHaveFocus();
    expect([...select.querySelectorAll('option')].map((o) => o.textContent)).toEqual(['443 · HTTPS', '8080 · HTTPS', '80 · HTTP']);
    await userEvent.selectOptions(select, '8080 · HTTPS');
    await connect();
    expect(sent()).toEqual({ deviceId: 'dev-1', discoveredAssetId: 'a1', port: 8080, scheme: 'https', skipTlsVerify: false });
  });

  it('says that the certificate could not be verified for this address, not why, and leaves the box to the person', async () => {
    await open({ pages: [NOT_VERIFIED] });
    const note = screen.getByTestId('proxy-popover-not-verified');
    expect(note).toHaveTextContent('The certificate of this asset could not be verified for this address.');
    expect(note).not.toHaveTextContent(/self-signed/i);
    const box = screen.getByTestId('proxy-popover-allow-self-signed');
    expect(box).not.toBeChecked();
    expect(box).toHaveAccessibleDescription(note.textContent!);
    await userEvent.click(box);
    await connect();
    expect(sent().skipTlsVerify).toBe(true);
  });

  it('says nothing about a certificate that has no verdict, and leaves the box unticked', async () => {
    await open({ pages: [{ port: 443, scheme: 'https', confirmed: true }] });
    expect(screen.queryByTestId('proxy-popover-not-verified')).toBeNull();
    expect(screen.queryByTestId('proxy-popover-not-checked')).toBeNull();
    expect(screen.queryByTestId('proxy-popover-scheme-select')).toBeNull();
    expect(screen.getByTestId('proxy-popover-allow-self-signed')).not.toBeChecked();
    await connect();
    expect(sent()).toMatchObject({ port: 443, scheme: 'https', skipTlsVerify: false });
  });

  it('does not carry the ticked box to another page', async () => {
    await open({ pages: [NOT_VERIFIED, { ...HTTPS, port: 9443 }] });
    await userEvent.click(screen.getByTestId('proxy-popover-allow-self-signed'));
    await userEvent.selectOptions(screen.getByLabelText('Port'), '9443 · HTTPS');
    expect(screen.getByTestId('proxy-popover-allow-self-signed')).not.toBeChecked();
    await connect();
    expect(sent()).toMatchObject({ port: 9443, skipTlsVerify: false });
  });

  it('does not keep the ticked box after the panel was closed', async () => {
    await open({ pages: [NOT_VERIFIED] });
    await userEvent.click(screen.getByTestId('proxy-popover-allow-self-signed'));
    await userEvent.keyboard('{Escape}');
    await userEvent.click(screen.getByTestId('network-detail-open-web-ui'));
    expect(screen.getByTestId('proxy-popover-allow-self-signed')).not.toBeChecked();
  });

  it('takes the tick back, and shows the new verdict, when a scan changes the verdict of the chosen page', async () => {
    const { rerender } = await open({ pages: [{ ...NOT_VERIFIED, tls: 'trusted' }] });
    await userEvent.click(screen.getByTestId('proxy-popover-allow-self-signed'));
    rerender(ui({ pages: [{ ...NOT_VERIFIED, tls: 'trusted' }] }));
    expect(screen.getByTestId('proxy-popover-allow-self-signed')).toBeChecked();
    rerender(ui({ pages: [NOT_VERIFIED] }));
    expect(screen.getByTestId('proxy-popover-allow-self-signed')).not.toBeChecked();
    expect(screen.getByTestId('proxy-popover-not-verified')).toBeInTheDocument();
  });

  it('closes, and forgets the tick, when it is given another asset', async () => {
    const { rerender } = await open({ pages: [NOT_VERIFIED] });
    await userEvent.click(screen.getByTestId('proxy-popover-allow-self-signed'));
    rerender(ui({ pages: [NOT_VERIFIED], assetId: 'a2' }));
    expect(screen.queryByTestId('network-detail-proxy-popover')).toBeNull();
    await userEvent.click(screen.getByTestId('network-detail-open-web-ui'));
    expect(screen.getByTestId('proxy-popover-allow-self-signed')).not.toBeChecked();
    await connect();
    expect(sent()).toMatchObject({ discoveredAssetId: 'a2', skipTlsVerify: false });
  });

  it('says when a page was not checked, and then lets the protocol be changed', async () => {
    await open({ pages: [UNCHECKED] });
    expect(screen.getByTestId('proxy-popover-not-checked')).toBeInTheDocument();
    await userEvent.selectOptions(screen.getByTestId('proxy-popover-scheme-select'), 'https');
    expect(screen.getByTestId('proxy-popover-page')).toHaveTextContent('80 · HTTPS');
    await connect();
    expect(sent()).toMatchObject({ port: 80, scheme: 'https' });
  });

  it('keeps the choice of an open panel when a refresh brings other pages', async () => {
    const { rerender } = await open({ pages: [HTTPS, NOT_VERIFIED] });
    await userEvent.selectOptions(screen.getByLabelText('Port'), '8080 · HTTPS');
    rerender(ui({ pages: [UNCHECKED] }));
    expect(screen.getByLabelText('Port')).toHaveDisplayValue('8080 · HTTPS');
    await userEvent.keyboard('{Escape}');
    await userEvent.click(screen.getByTestId('network-detail-open-web-ui'));
    expect(screen.getByTestId('proxy-popover-page')).toHaveTextContent('80 · HTTP');
  });
});

describe('ProxyConnectPopover: a scan that ends while the page is open', () => {
  it('takes the scheme of a page confirmed since, not the one picked before', async () => {
    const { rerender } = await open({ pages: [UNCHECKED] });
    await userEvent.selectOptions(screen.getByTestId('proxy-popover-scheme-select'), 'https');
    await userEvent.keyboard('{Escape}');
    rerender(ui({ pages: [{ ...UNCHECKED, confirmed: true }] }));
    await userEvent.click(screen.getByTestId('network-detail-open-web-ui'));
    expect(screen.getByTestId('proxy-popover-page')).toHaveTextContent('80 · HTTP');
    expect(screen.getByTestId('proxy-popover-page')).not.toHaveTextContent('HTTPS');
    await connect();
    expect(sent()).toMatchObject({ port: 80, scheme: 'http' });
  });

  it('leaves an open panel in place when the pages are gone, and then offers nothing', async () => {
    const { rerender } = await open({ pages: [HTTPS] });
    rerender(ui({ pages: [] }));
    expect(screen.getByTestId('proxy-popover-page')).toHaveTextContent('443 · HTTPS');
    expect(screen.getByTestId('proxy-popover-bridge-select')).toHaveFocus();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('gives the focus to "Other port" when its own button went with the pages', async () => {
    const both = (pages: WebPage[]) => <>{ui({ pages })}{ui({ variant: 'other' })}</>;
    const { rerender } = render(both([HTTPS]));
    await userEvent.click(screen.getByTestId('network-detail-open-web-ui'));
    rerender(both([]));
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByTestId('network-detail-open-web-ui')).toBeNull();
    expect(screen.getByTestId('network-detail-other-port')).toHaveFocus();
  });
});

describe('ProxyConnectPopover: another port', () => {
  it('starts with an empty port that is not called wrong yet, and cannot connect', async () => {
    await open({ variant: 'other' });
    const field = screen.getByTestId('proxy-popover-port');
    expect(field).toHaveValue(null);
    expect(field).toHaveFocus();
    expect(field).toHaveAttribute('aria-invalid', 'false');
    expect(screen.queryByTestId('proxy-popover-port-error')).toBeNull();
    expect(screen.getByTestId('proxy-popover-connect')).toBeDisabled();
  });

  it('connects to the typed port with a protocol that fits it and can be changed', async () => {
    await open({ variant: 'other' });
    await userEvent.type(screen.getByTestId('proxy-popover-port'), '8443');
    expect(screen.getByTestId('proxy-popover-scheme-select')).toHaveValue('https');
    await userEvent.selectOptions(screen.getByTestId('proxy-popover-scheme-select'), 'http');
    await connect();
    expect(sent()).toEqual({ deviceId: 'dev-1', discoveredAssetId: 'a1', port: 8443, scheme: 'http', skipTlsVerify: false });
  });
});

describe('ProxyConnectPopover: when the device was last seen', () => {
  const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();

  it('shows it at Connect after more than a day', async () => {
    await open({ pages: [HTTPS], lastSeenAt: hoursAgo(50) });
    expect(screen.getByTestId('proxy-popover-last-seen')).toHaveTextContent('2 days ago');
    expect(screen.getByTestId('proxy-popover-connect')).toHaveAccessibleDescription(/2 days ago/);
  });

  it.each([['within a day', hoursAgo(23)], ['never', null], ['at a time that cannot be read', 'junk']])('says nothing for a device seen %s', async (_when, lastSeenAt) => {
    await open({ pages: [HTTPS], lastSeenAt });
    expect(screen.queryByTestId('proxy-popover-last-seen')).toBeNull();
  });
});

it.each([
  ['header', 'network-detail-open-web-ui'],
  ['other', 'network-detail-other-port'],
] as const)('the panel of the %s button starts under it, and stays inside the window', async (variant, trigger) => {
  const at = (left: number, right: number) =>
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({ left, right, top: 300, bottom: 336 } as DOMRect);
  vi.stubGlobal('innerWidth', 390);
  const rect = at(33, 165);
  const view = await open({ variant, pages: [HTTPS] });
  expect(screen.getByTestId('network-detail-proxy-popover')).toHaveStyle({ left: '33px' });
  view.unmount();
  rect.mockRestore();
  at(260, 340);
  await open({ variant, pages: [HTTPS] });
  const left = parseInt(screen.getByTestId('network-detail-proxy-popover').style.left, 10);
  expect(left + 288).toBeLessThanOrEqual(390);
  expect(left).toBeGreaterThanOrEqual(0);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('the panel on a low screen', () => {
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
  const on = async (innerHeight: number, top: number) => {
    vi.stubGlobal('innerHeight', innerHeight);
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({ left: 33, right: 165, top, bottom: top + 36 } as DOMRect);
    await open({ variant: 'header', pages: [HTTPS] });
    return screen.getByTestId('network-detail-proxy-popover');
  };

  it('is no higher than the space under the button, and its content scrolls', async () => {
    const panel = await on(360, 120);
    // 360 - 156 (the button's lower edge) - 4 (the gap) - 8 (the edge)
    expect(panel).toHaveStyle({ top: '160px', maxHeight: '192px' });
    expect(panel).toHaveClass('overflow-y-auto');
  });

  it('is no higher than the space above the button when that is the larger one', async () => {
    // 220 - 4 - 8
    expect(await on(360, 220)).toHaveStyle({ bottom: '144px', maxHeight: '208px' });
  });

  it('stays inside the window when its button has scrolled out of it', async () => {
    expect(await on(360, 900)).toHaveStyle({ maxHeight: '344px' });
  });
});
