import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import RemoteToolsPage from './RemoteToolsPage';
import { fetchWithAuth } from '@/stores/auth';

/** The real terminal in the page: a command keeps running while the technician looks at another tab. */

vi.mock('@/stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  handleSessionExpired: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (select: (state: unknown) => unknown) => select({ user: null }),
}));
vi.mock('@/hooks/useEventStream', () => ({
  useEventStream: () => ({ connected: false, subscribe: vi.fn(), send: vi.fn() }),
}));
vi.mock('./ConnectDesktopButton', () => ({ default: () => <button type="button">connect</button> }));

const term = { built: 0, disposed: 0, focused: 0, blurred: 0, fitted: 0, written: [] as string[], container: null as HTMLElement | null };
vi.mock('@xterm/xterm', () => ({
  Terminal: function () {
    term.built += 1;
    return {
      loadAddon() {}, open(container: HTMLElement) { term.container = container; }, writeln() {}, clear() {},
      write(text: string) { term.written.push(text); },
      onData: () => ({ dispose() {} }), onResize: () => ({ dispose() {} }),
      dispose() { term.disposed += 1; }, focus() { term.focused += 1; }, blur() { term.blurred += 1; }, getSelection: () => '', rows: 24, cols: 80,
    };
  },
}));
vi.mock('@xterm/addon-fit', () => ({
  FitAddon: function () { return { fit() { term.fitted += 1; }, proposeDimensions: () => ({ cols: 80, rows: 24 }) }; },
}));
vi.mock('@xterm/addon-web-links', () => ({ WebLinksAddon: function () { return {}; } }));
vi.mock('@xterm/xterm/css/xterm.css?inline', () => ({ default: '.xterm {}' }));

class MockSocket {
  static OPEN = 1;
  static all: MockSocket[] = [];
  readyState = 1;
  closed = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  constructor(public url: string) { MockSocket.all.push(this); queueMicrotask(() => this.onopen?.()); }
  send() {}
  close() { this.closed += 1; this.readyState = 3; }
  says(message: unknown) { act(() => this.onmessage?.({ data: JSON.stringify(message) })); }
}

let observers: Array<() => void> = [];
class MockResizeObserver {
  constructor(callback: () => void) { observers.push(callback); }
  observe() {}
  unobserve() {}
  disconnect() {}
}

const answer = (payload: unknown): Response => new Response(JSON.stringify(payload), { status: 200 });

beforeEach(() => {
  Object.assign(term, { built: 0, disposed: 0, focused: 0, blurred: 0, fitted: 0, written: [], container: null });
  MockSocket.all = [];
  observers = [];
  vi.stubGlobal('WebSocket', MockSocket);
  vi.stubGlobal('ResizeObserver', MockResizeObserver);
  vi.mocked(fetchWithAuth).mockReset();
  vi.mocked(fetchWithAuth).mockImplementation(async (url) => {
    const path = new URL(String(url), 'http://x').pathname;
    if (path === '/devices/device-1') return answer({ hostname: 'host-1', osType: 'windows' });
    if (path === '/remote/sessions') return answer({ id: 'session-1' });
    if (path.endsWith('/ws-ticket')) return answer({ ticket: 'ticket-1' });
    return answer({ data: [] });
  });
});

afterEach(() => {
  cleanup();
  window.location.hash = '';
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const tab = (name: RegExp) => screen.getByRole('button', { name });
const pane = () => screen.getByTestId('remote-terminal-pane');

const openTerminal = async () => {
  window.location.hash = '#terminal';
  const view = render(<RemoteToolsPage deviceId="device-1" deviceName="host-1" deviceOs="windows" />);
  await waitFor(() => expect(MockSocket.all).toHaveLength(1), { timeout: 3000 });
  await act(async () => {});
  return { ...view, socket: MockSocket.all[0]! };
};
const connect = (socket: MockSocket) => {
  socket.says({ type: 'connected' });
  socket.says({ type: 'output', data: 'C:\\>' });
};

describe('Remote Tools keeps an open terminal', () => {
  it('a change of the tab neither ends the session nor opens a second one', async () => {
    const { socket } = await openTerminal();
    connect(socket);
    fireEvent.click(tab(/^Processes/));
    expect(pane()).not.toBeVisible();
    // The output that comes meanwhile is there when the technician returns.
    socket.says({ type: 'output', data: 'copied 4 files' });
    fireEvent.click(tab(/^Terminal/));
    expect(pane()).toBeVisible();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 600)); });
    expect(term.written).toContain('copied 4 files');
    expect(MockSocket.all).toHaveLength(1);
    expect(socket.closed).toBe(0);
    expect(term).toMatchObject({ built: 1, disposed: 0 });
  });

  it('is not started before its tab was opened', async () => {
    window.location.hash = '#processes';
    render(<RemoteToolsPage deviceId="device-1" deviceName="host-1" deviceOs="windows" />);
    await screen.findByTestId('remote-device-line');
    expect(screen.queryByTestId('remote-terminal-pane')).toBeNull();
    expect(term.built).toBe(0);
  });

  it('is measured and focused when its tab is shown, never while it is hidden', async () => {
    const { socket } = await openTerminal();
    fireEvent.click(tab(/^Processes/));
    Object.assign(term, { focused: 0, fitted: 0 });
    // Hiding changes its size to nothing, and the session becomes ready meanwhile.
    act(() => observers.forEach((notify) => notify()));
    connect(socket);
    expect(term).toMatchObject({ focused: 0, fitted: 0 });
    fireEvent.click(tab(/^Terminal/));
    expect(term.focused).toBe(1);
    expect(term.fitted).toBeGreaterThanOrEqual(1);
  });

  it('its tab says that a session is running, until it ends', async () => {
    const { socket } = await openTerminal();
    expect(tab(/^Terminal$/)).toBeInTheDocument();
    connect(socket);
    fireEvent.click(tab(/^Processes/));
    expect(tab(/^Terminal.*A session is running/)).toBeInTheDocument();
    act(() => socket.onclose?.({ code: 1000 }));
    expect(tab(/^Terminal$/)).toBeInTheDocument();
  });

  it('leaving the page ends the session, also from another tab', async () => {
    const { socket, unmount } = await openTerminal();
    connect(socket);
    fireEvent.click(tab(/^Processes/));
    unmount();
    expect(socket.closed).toBe(1);
    expect(term.disposed).toBe(1);
  });

  it.each(['/remote/sessions', '/remote/sessions/session-1/ws-ticket'])('leaving while %s is under way opens nothing and ends the session', async (slow) => {
    let release: () => void = () => {};
    const serve = vi.mocked(fetchWithAuth).getMockImplementation()!;
    vi.mocked(fetchWithAuth).mockImplementation(async (url, init) => {
      if (String(url) === slow) await new Promise<void>((resolve) => { release = resolve; });
      return serve(url, init);
    });
    const sent = (path: string) => vi.mocked(fetchWithAuth).mock.calls.filter(([url]) => String(url) === path);
    window.location.hash = '#terminal';
    const { unmount } = render(<RemoteToolsPage deviceId="device-1" deviceName="host-1" deviceOs="windows" />);
    await waitFor(() => expect(sent(slow)).toHaveLength(1), { timeout: 3000 });
    unmount();
    await act(async () => { release(); await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(MockSocket.all).toHaveLength(0);
    expect(sent('/remote/sessions/session-1/end')).toHaveLength(1);
  });

  it('another device never gets the terminal of the former one', async () => {
    const { socket, rerender } = await openTerminal();
    connect(socket);
    rerender(<RemoteToolsPage deviceId="device-2" deviceName="host-2" deviceOs="windows" />);
    expect(socket.closed).toBe(1);
  });

  it('another device gets no terminal before its tab is opened', async () => {
    const { rerender } = await openTerminal();
    fireEvent.click(tab(/^Processes/));
    const before = term.built;
    rerender(<RemoteToolsPage deviceId="device-2" deviceName="host-2" deviceOs="windows" />);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(screen.queryByTestId('remote-terminal-pane')).toBeNull();
    expect(term.built).toBe(before);
  });

  it('gives the focus away when it is hidden, so that no key goes to it', async () => {
    const { socket } = await openTerminal();
    connect(socket);
    expect(term.blurred).toBe(0);
    // Back changes the tab without a click that would move the focus.
    act(() => { window.location.hash = '#processes'; window.dispatchEvent(new HashChangeEvent('hashchange')); });
    expect(pane()).not.toBeVisible();
    expect(term.blurred).toBe(1);
  });

  describe('a page whose first tab is the terminal', () => {
    it.each([
      ['#processes', false],
      ['', true],
      ['#terminal', true],
    ])('with the address "%s": opens the terminal: %s', async (hash, opens) => {
      window.location.hash = hash;
      render(<RemoteToolsPage deviceId="device-1" deviceName="host-1" deviceOs="windows" initialTab="terminal" />);
      if (opens) {
        await waitFor(() => expect(MockSocket.all).toHaveLength(1), { timeout: 3000 });
        expect(pane()).toBeVisible();
      } else {
        await screen.findByTestId('remote-device-line');
        await act(async () => { await new Promise((resolve) => setTimeout(resolve, 700)); });
        expect(screen.queryByTestId('remote-terminal-pane')).toBeNull();
        expect(term.built).toBe(0);
        expect(MockSocket.all).toHaveLength(0);
      }
    });
  });
});
