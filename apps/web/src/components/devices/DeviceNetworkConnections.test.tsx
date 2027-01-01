import '@/lib/i18n';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', async (original) => ({ ...(await original<typeof import('../../stores/auth')>()), fetchWithAuth: fetchMock }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

import { useAuthStore } from '../../stores/auth';
import { encodeListFilter } from '../shared/list/listFilterCodec';
import DeviceNetworkConnections from './DeviceNetworkConnections';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const connection = (id: string, over: object = {}) => ({
  id, protocol: 'tcp', localAddr: '10.0.0.5', localPort: 443, remoteAddr: null, remotePort: null, state: 'LISTEN', pid: 1, processName: id,
  updatedAt: '2026-10-01T10:00:00Z', ...over,
});
const ROWS = [
  connection('nginx', { pid: 900, updatedAt: '2026-10-01T10:05:00Z' }),
  connection('chrome', { localPort: 50123, remoteAddr: '203.0.113.9', remotePort: 8443, state: 'ESTABLISHED', pid: 70 }),
  connection('dnsmasq', { protocol: 'udp', localPort: 53, state: null, pid: 8 }),
];
const table = () => screen.findByTestId('device-connections-table');
const processes = () => within(screen.getByTestId('device-connections-table')).getAllByRole('row').slice(1)
  .map((row) => row.querySelectorAll('td')[4]?.textContent);
const search = (text: string) => fireEvent.change(screen.getByTestId('device-connections-filter-search'), { target: { value: text } });
const pick = (field: RegExp) => {
  fireEvent.click(screen.getByTestId('device-connections-filter-add'));
  fireEvent.click(within(screen.getByTestId('device-connections-filter-fields')).getByRole('button', { name: field }));
};

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => json({ data: ROWS }));
  window.localStorage.clear();
  window.history.replaceState(null, '', '/devices/d-1#connections');
  useAuthStore.setState({ user: { id: 'u1' } as never, preferencesUnread: false });
});

describe('the network connections of a device', () => {
  it('reads them once, and shows the columns of before in their order', async () => {
    render(<DeviceNetworkConnections deviceId="d-1" />);
    const heads = within(await table()).getAllByRole('columnheader').map((th) => th.textContent?.trim());
    expect(heads.slice(0, 6)).toEqual(['Protocol', 'Local', 'Remote', 'State', 'Process', 'Pid']);
    expect(within(screen.getByTestId('device-connections-table')).getAllByRole('row')[2]).toHaveTextContent(
      /TCP.*10\.0\.0\.5:50123.*203\.0\.113\.9:8443.*ESTABLISHED.*chrome.*70/,
    );
    expect(fetchMock.mock.calls).toEqual([['/devices/d-1/connections']]);
  });

  it('says when the device reported them: the newest time of the rows', async () => {
    render(<DeviceNetworkConnections deviceId="d-1" />);
    await table();
    const { formatDateTime } = await import('@/lib/dateTimeFormat');
    expect(screen.getByTestId('device-connections-reported')).toHaveTextContent(`Reported ${formatDateTime('2026-10-01T10:05:00Z')}`);
  });

  it.each([['process', 'NGINX', 'nginx'], ['address', '203.0.113', 'chrome'], ['port', ':53', 'dnsmasq']])(
    'finds a connection by its %s, without a request, and keeps the open tab in the address',
    async (_what, text, found) => {
      render(<DeviceNetworkConnections deviceId="d-1" />);
      await table();
      search(text);
      expect(processes()).toEqual([found]);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(window.location.hash).toMatch(/^#connections&/);
      expect(window.location.hash).toContain('connections.q=');
    },
  );

  it('filters by protocol and by state', async () => {
    render(<DeviceNetworkConnections deviceId="d-1" />);
    await table();
    pick(/Protocol/);
    expect(processes()).toEqual(['nginx', 'chrome']);
    pick(/State/);
    expect(processes()).toEqual(['chrome']);
  });

  it('opens a link with its search and order', async () => {
    window.history.replaceState(null, '', '/devices/d-1#connections&connections.q=10.0.0.5&connections.sort=pid.asc');
    render(<DeviceNetworkConnections deviceId="d-1" />);
    await table();
    expect(processes()).toEqual(['dnsmasq', 'chrome', 'nginx']);
  });

  it('stands on pages, sorts all of them by number, and says how many there are', async () => {
    fetchMock.mockImplementation(async () => json({ data: Array.from({ length: 120 }, (_, i) => connection(`p-${i}`, { pid: 120 - i })) }));
    render(<DeviceNetworkConnections deviceId="d-1" />);
    await table();
    expect(processes()).toHaveLength(50);
    expect(screen.getByTestId('device-connections-pager-range')).toHaveTextContent('120');
    fireEvent.click(screen.getByTestId('device-connections-table-sort-pid'));
    expect(processes()[0]).toBe('p-119');
    expect(processes()[9]).toBe('p-110');
  });

  it('a filter on a state no connection is in finds nothing, and can be cleared', async () => {
const filter = encodeListFilter({ operator: 'AND', conditions: [{ field: 'state', operator: 'equals', value: 'FIN_WAIT_1' }] });
    window.history.replaceState(null, '', `/devices/d-1#connections&connections.filters=${filter}`);
    render(<DeviceNetworkConnections deviceId="d-1" />);
    fireEvent.click(await screen.findByTestId('device-connections-state-clear-filters'));
    await table();
  });

  it('tells no match from no connection', async () => {
    const first = render(<DeviceNetworkConnections deviceId="d-1" />);
    await table();
    search('postgres');
    expect(screen.getByTestId('device-connections-state-no-match')).toHaveTextContent('No connections match');
    first.unmount();
    window.history.replaceState(null, '', '/devices/d-1#connections');
    fetchMock.mockImplementation(async () => json({ data: [] }));
    render(<DeviceNetworkConnections deviceId="d-1" />);
    expect(await screen.findByTestId('device-connections-empty')).toHaveTextContent('No active network connections reported.');
    expect(screen.queryByTestId('device-connections-reported')).toBeNull();
  });

  it('Refresh reads again and keeps the search; a failure keeps the rows and says so', async () => {
    render(<DeviceNetworkConnections deviceId="d-1" />);
    await table();
    search('chrome');
    fetchMock.mockImplementation(async () => json({}, 500));
    fireEvent.click(screen.getByTestId('device-connections-refresh'));
    expect(await screen.findByTestId('device-connections-stale')).toBeInTheDocument();
    expect(processes()).toEqual(['chrome']);
  });

  it('a first read that fails offers Retry', async () => {
    fetchMock.mockImplementationOnce(async () => json({}, 500));
    render(<DeviceNetworkConnections deviceId="d-1" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
    await table();
    expect(processes()).toHaveLength(3);
  });

  it('drops the late answer of the device before', async () => {
    let late: (r: Response) => void = () => {};
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => { late = resolve; }));
    const view = render(<DeviceNetworkConnections deviceId="d-1" />);
    fetchMock.mockImplementation(async () => json({ data: [connection('second')] }));
    view.rerender(<DeviceNetworkConnections deviceId="d-2" />);
    await table();
    await act(async () => { late(json({ data: ROWS })); });
    expect(processes()).toEqual(['second']);
  });

  it('on a phone each connection is a card headed by its process', async () => {
    render(<DeviceNetworkConnections deviceId="d-1" />);
    const card = await screen.findByTestId('device-connections-cards-card-chrome');
    expect(card).toHaveTextContent(/^chrome/);
    expect(card).toHaveTextContent('203.0.113.9:8443');
  });
});
