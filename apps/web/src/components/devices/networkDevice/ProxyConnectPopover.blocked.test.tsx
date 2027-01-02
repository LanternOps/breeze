// A browser may refuse the new tab. The tunnel is there all the same, so the
// panel keeps its address and the person opens it by hand.
import '@/lib/i18n';

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WebPage } from '@breeze/shared';

import { ProxyConnectPopover } from './ProxyConnectPopover';
import { fetchWithAuth } from '../../../stores/auth';
import { showToast } from '../../shared/Toast';

const signedIn = vi.hoisted(() => ({ id: 'user-1' }));
vi.mock('../../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: (select: (state: unknown) => unknown) => select({ user: { id: signedIn.id, permissions: [{ resource: '*', action: '*' }] } }),
}));
vi.mock('../../shared/Toast', () => ({ showToast: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);
const PAGES: WebPage[] = [
  { port: 80, scheme: 'http', confirmed: true },
  { port: 8080, scheme: 'http', confirmed: true },
];
const TAB = {} as Window;
const announce = vi.fn();
// What is kept of a blocked tab outlives the panel, so each test has an asset of its own.
let assetId = '';
let count = 0;

const show = (row = false) => render(
  <ProxyConnectPopover
    variant={row ? 'row' : 'header'}
    defaultOpen={row}
    assetId={assetId}
    assetIp="10.0.0.5"
    pages={PAGES}
    suggestedBridgeDeviceId="dev-1"
    devices={[{ id: 'dev-1', name: 'Bridge', online: true }]}
    devicesError={false}
    onRetryDevices={() => {}}
    onAnnounce={announce}
  />,
);
const openPanel = () => userEvent.click(screen.getByTestId('network-detail-open-web-ui'));
const connect = () => userEvent.click(screen.getByTestId('proxy-popover-connect'));
const link = () => screen.queryByTestId('proxy-popover-open-by-hand');

beforeEach(() => {
  assetId = `asset-${++count}`;
  signedIn.id = 'user-1';
  vi.spyOn(window, 'open').mockReturnValue(null);
  let tunnels = 0;
  fetchMock.mockImplementation(async () => new Response(JSON.stringify({ tunnel: { id: `tun-${++tunnels}` } }), {
    status: 200, headers: { 'Content-Type': 'application/json' },
  }));
});
afterEach(() => { vi.useRealTimers(); });

describe('ProxyConnectPopover: the browser blocks the new tab', () => {
  it('stays open, says so, and puts the focus on a link to the page', async () => {
    show();
    await openPanel();
    await connect();
    await waitFor(() => expect(link()).toHaveFocus());
    expect(link()).toHaveAttribute('href', expect.stringContaining('/remote/proxy/tun-1?'));
    expect(link()).toHaveAttribute('target', '_blank');
    expect(link()).toHaveAttribute('rel', 'noopener');
    expect(screen.getByTestId('proxy-popover-blocked')).toHaveTextContent('Your browser blocked the new tab');
    expect(announce).toHaveBeenCalledTimes(1);
    expect(announce.mock.calls[0]![0]).toContain('Your browser blocked the new tab');
  });

  it('closes and tells of the opened tab when the browser lets it through', async () => {
    vi.mocked(window.open).mockReturnValue(TAB);
    show();
    await openPanel();
    await connect();
    await waitFor(() => expect(screen.queryByTestId('proxy-popover-connect')).toBeNull());
    expect(announce.mock.calls).toEqual([['Web UI opened in a new tab']]);
  });

  it('the link closes the panel, and the next Connect makes a new tunnel', async () => {
    show();
    await openPanel();
    await connect();
    await waitFor(() => expect(link()).not.toBeNull());
    await userEvent.click(link()!);
    expect(screen.queryByTestId('network-detail-proxy-popover')).toBeNull();
    expect(screen.getByTestId('network-detail-open-web-ui')).toHaveFocus();
    expect(announce).toHaveBeenLastCalledWith('Web UI opened in a new tab');
    await openPanel();
    expect(link()).toBeNull();
    await connect();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  });

  it('a second Connect opens the same tunnel, also after the panel was closed or drawn anew', async () => {
    show();
    await openPanel();
    await connect();
    await waitFor(() => expect(link()).not.toBeNull());
    await connect();
    await waitFor(() => expect(window.open).toHaveBeenCalledTimes(2));
    expect(link()).toHaveFocus();
    cleanup();
    show();
    await openPanel();
    expect(link()).not.toBeNull();
    vi.mocked(window.open).mockReturnValue(TAB);
    await connect();
    await waitFor(() => expect(link()).toBeNull());
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(vi.mocked(window.open).mock.calls.every(([url]) => String(url).includes('/remote/proxy/tun-1?'))).toBe(true);
  });

  it('another page is another tunnel, and the link is only about its own page', async () => {
    show();
    await openPanel();
    await connect();
    await waitFor(() => expect(link()).not.toBeNull());
    await userEvent.selectOptions(screen.getByTestId('proxy-popover-page-select'), '8080 · HTTP');
    expect(link()).toBeNull();
    await connect();
    await waitFor(() => expect(link()).toHaveAttribute('href', expect.stringContaining('/remote/proxy/tun-2?')));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('says when the link has run out, moves the focus to Connect, and Connect then makes a new tunnel', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], shouldAdvanceTime: true });
    show();
    await openPanel();
    await connect();
    await waitFor(() => expect(link()).toHaveFocus());
    await act(async () => { await vi.advanceTimersByTimeAsync(9 * 60_000); });
    expect(link()).not.toBeNull();
    // The server gives a tunnel without a visitor up after ten minutes.
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(link()).toBeNull();
    expect(screen.getByTestId('proxy-popover-blocked')).toHaveTextContent('The link has expired');
    expect(screen.getByTestId('proxy-popover-connect')).toHaveFocus();
    expect(announce).toHaveBeenLastCalledWith(expect.stringContaining('The link has expired'));
    await connect();
    await waitFor(() => expect(link()).toHaveAttribute('href', expect.stringContaining('/remote/proxy/tun-2?')));
  });

  it('says so in a toast with the way to the page when the panel was closed before the answer', async () => {
    let answer!: (response: Response) => void;
    fetchMock.mockReturnValueOnce(new Promise<Response>((resolve) => { answer = resolve; }));
    show();
    await openPanel();
    await connect();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByTestId('network-detail-proxy-popover')).toBeNull();
    await act(async () => answer(new Response(JSON.stringify({ tunnel: { id: 'tun-late' } }), { status: 200, headers: { 'Content-Type': 'application/json' } })));
    await waitFor(() => expect(showToast).toHaveBeenCalled());
    const toast = vi.mocked(showToast).mock.calls[0]![0];
    expect(toast.message).toContain('Your browser blocked the new tab');
    expect(screen.queryByTestId('network-detail-proxy-popover')).toBeNull();
    vi.mocked(window.open).mockClear().mockReturnValue(TAB);
    act(() => toast.action!.onClick());
    expect(window.open).toHaveBeenCalledWith(expect.stringContaining('/remote/proxy/tun-late?'), '_blank');
  });

  it('says so in a toast too when another page was chosen before the answer', async () => {
    let answer!: (response: Response) => void;
    fetchMock.mockReturnValueOnce(new Promise<Response>((resolve) => { answer = resolve; }));
    show();
    await openPanel();
    await connect();
    await userEvent.selectOptions(screen.getByTestId('proxy-popover-page-select'), '8080 · HTTP');
    await act(async () => answer(new Response(JSON.stringify({ tunnel: { id: 'tun-late' } }), { status: 200, headers: { 'Content-Type': 'application/json' } })));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning' })));
    expect(link()).toBeNull();
    await userEvent.selectOptions(screen.getByTestId('proxy-popover-page-select'), '80 · HTTP');
    expect(link()).toHaveAttribute('href', expect.stringContaining('/remote/proxy/tun-late?'));
  });

  it('is not offered to the next person who signs in on the same page', async () => {
    show();
    await openPanel();
    await connect();
    await waitFor(() => expect(link()).not.toBeNull());
    cleanup();
    signedIn.id = 'user-2';
    show();
    await openPanel();
    expect(link()).toBeNull();
    await connect();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  });

  it('a computer that slept: neither Connect nor the link opens the tunnel that is gone', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    show();
    await openPanel();
    await connect();
    await waitFor(() => expect(link()).toHaveFocus());
    // The clock went on, the timers of the page did not.
    vi.setSystemTime(Date.now() + 60 * 60_000);
    await connect();
    await waitFor(() => expect(link()).toHaveAttribute('href', expect.stringContaining('/remote/proxy/tun-2?')));
    vi.setSystemTime(Date.now() + 60 * 60_000);
    await userEvent.click(link()!);
    expect(link()).toBeNull();
    expect(screen.getByTestId('proxy-popover-blocked')).toHaveTextContent('The link has expired');
    expect(screen.getByTestId('proxy-popover-connect')).toHaveFocus();
  });

  it('drawing the panel again after the time ran out does not take the link away without a word', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], shouldAdvanceTime: true });
    show();
    await openPanel();
    await connect();
    await waitFor(() => expect(link()).toHaveFocus());
    vi.setSystemTime(Date.now() + 60 * 60_000);
    await userEvent.selectOptions(screen.getByTestId('proxy-popover-page-select'), '80 · HTTP');
    fireEvent.change(screen.getByTestId('proxy-popover-page-select'), { target: { value: '8080/http' } });
    fireEvent.change(screen.getByTestId('proxy-popover-page-select'), { target: { value: '80/http' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    expect(screen.getByTestId('proxy-popover-blocked')).toHaveTextContent('The link has expired');
    expect(announce).toHaveBeenLastCalledWith(expect.stringContaining('The link has expired'));
  });

  it('a list row: closed and opened again before the answer, Connect waits for the first tunnel', async () => {
    let answer!: (response: Response) => void;
    fetchMock.mockReturnValueOnce(new Promise<Response>((resolve) => { answer = resolve; }));
    show(true);
    await connect();
    cleanup();
    show(true);
    await connect();
    await act(async () => answer(new Response(JSON.stringify({ tunnel: { id: 'tun-row' } }), { status: 200, headers: { 'Content-Type': 'application/json' } })));
    await waitFor(() => expect(link()).toHaveFocus());
    expect(link()).toHaveAttribute('href', expect.stringContaining('/remote/proxy/tun-row?'));
    expect(screen.getByTestId('proxy-popover-connect')).toBeEnabled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('a press with the middle button opens the page too', async () => {
    show();
    await openPanel();
    await connect();
    await waitFor(() => expect(link()).not.toBeNull());
    fireEvent(link()!, new MouseEvent('auxclick', { bubbles: true, button: 1 }));
    expect(screen.queryByTestId('network-detail-proxy-popover')).toBeNull();
  });
});
