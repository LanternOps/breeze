import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import RemoteToolsPage from './RemoteToolsPage';
import { fetchWithAuth } from '@/stores/auth';

vi.mock('@/stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  handleSessionExpired: vi.fn(),
  registerOrgIdProvider: vi.fn(),
}));
vi.mock('@/hooks/useEventStream', () => ({
  useEventStream: () => ({ connected: false, subscribe: vi.fn(), send: vi.fn() }),
}));
vi.mock('./ConnectDesktopButton', () => ({ default: () => <button type="button">connect</button> }));
vi.mock('./RemoteTerminal', () => ({ default: () => <div data-testid="remote-terminal-stub" /> }));

const fetchMock = vi.mocked(fetchWithAuth);

const answer = (payload: unknown, status = 200): Response =>
  new Response(JSON.stringify(payload), { status, headers: { 'Content-Type': 'application/json' } });

type Handler = (url: URL, init?: RequestInit) => Response | Promise<Response> | undefined;
let handlers: Handler[] = [];
/** The first handler that answers wins; the device itself is a Windows machine. */
const on = (handler: Handler) => handlers.unshift(handler);
const requests = (part: string) =>
  fetchMock.mock.calls.map(([url, init]) => ({ url: new URL(String(url), 'http://x'), init })).filter(({ url }) => url.pathname.includes(part));

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  handlers = [(url) => (url.pathname === '/devices/device-1' ? answer({ hostname: 'host-1', osType: 'windows' }) : answer({ data: [] }))];
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (path, init) => {
    const url = new URL(String(path), 'http://x');
    for (const handler of handlers) {
      const response = await handler(url, init);
      if (response) return response;
    }
    throw new Error(`no answer for ${url.pathname}`);
  });
});

afterEach(() => {
  cleanup();
  window.location.hash = '';
  vi.restoreAllMocks();
});

const open = (tab: string) => {
  window.location.hash = `#${tab}`;
  return render(<RemoteToolsPage deviceId="device-1" deviceName="host-1" deviceOs="windows" />);
};

describe('RemoteToolsPage registry', () => {
  it('sends a 64-bit edit as text, with the value it started from', async () => {
    on((url) => (url.pathname.endsWith('/registry/values')
      ? answer({ data: [{ name: 'Counter', type: 'REG_QWORD', data: '9007199254740993', dataText: '9007199254740993', exact: true }] })
      : undefined));
    on((_url, init) => (init?.method === 'PUT' ? answer({ success: true }) : undefined));
    open('registry');
    await screen.findByText('Counter');
    fireEvent.click(screen.getByTitle('Edit'));
    fireEvent.change(screen.getByTestId('registry-number-input'), { target: { value: 'FFFFFFFFFFFFFFFF' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(requests('/registry/value').some(({ init }) => init?.method === 'PUT')).toBe(true));
    const put = requests('/registry/value').find(({ init }) => init?.method === 'PUT')!;
    expect(JSON.parse(String(put.init!.body))).toEqual({
      hive: 'HKEY_LOCAL_MACHINE',
      path: '',
      name: 'Counter',
      type: 'REG_QWORD',
      data: '18446744073709551615',
      expected: { type: 'REG_QWORD', data: '9007199254740993' },
    });
  });
});
