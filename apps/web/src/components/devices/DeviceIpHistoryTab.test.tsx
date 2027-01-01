import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import DeviceIpHistoryTab from './DeviceIpHistoryTab';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);

const entry = (n: number, over = {}) => ({
  id: `ip-${n}`, interfaceName: 'eth0', ipAddress: `192.0.2.${n}`, ipType: 'ipv4', assignmentType: 'dhcp',
  firstSeen: '2026-12-01T00:00:00Z', lastSeen: '2026-12-02T00:00:00Z', isActive: true, ...over,
});
const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const page = (data: unknown[], nextCursor: string | null = null) => answer({ deviceId: 'd1', count: data.length, data, nextCursor, interfaces: ['eth0', 'wlan0'] });

/** The query of each request, in order. */
const asked = () => fetchMock.mock.calls.map(([url]) => Object.fromEntries(new URLSearchParams(String(url).split('?')[1])));
const row = (n: number) => screen.findByTestId(`ip-history-table-row-ip-${n}`);
const noRow = (n: number) => expect(screen.queryByTestId(`ip-history-table-row-ip-${n}`)).toBeNull();

beforeEach(() => {
  fetchMock.mockReset();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('the IP history of a device', () => {
  it('asks the server for an older date, and shows what it finds there', async () => {
    fetchMock.mockImplementation(async (url) => page(String(url).includes('to=') ? [entry(7)] : [entry(1)]));
    render(<DeviceIpHistoryTab deviceId="d1" />);
    await row(1);
    fireEvent.change(screen.getByLabelText('Since'), { target: { value: '2025-01-01' } });
    fireEvent.change(screen.getByLabelText('Until'), { target: { value: '2025-01-31' } });
    await row(7);
    noRow(1);
    expect(asked().at(-1)).toEqual({
      limit: '50',
      from: new Date(2025, 0, 1).toISOString(),
      to: new Date(new Date(2025, 1, 1).getTime() - 1).toISOString(),
    });
    expect(screen.queryByText(/Narrow filters/)).toBeNull();
  });

  it('sends every other filter as well, and the interfaces to choose from are those of the whole history', async () => {
    fetchMock.mockImplementation(async () => page([entry(1)]));
    render(<DeviceIpHistoryTab deviceId="d1" />);
    await row(1);
    // No row on this page has wlan0.
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Interface' }), 'wlan0');
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Assignment' }), 'static');
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Type' }), 'ipv6');
    await userEvent.click(screen.getByRole('checkbox', { name: 'Active only' }));
    await userEvent.type(screen.getByRole('textbox'), ' 10.0 ');
    await waitFor(() => expect(asked().at(-1)).toEqual({
      limit: '50', interface: 'wlan0', assignment: 'static', ip_type: 'ipv6', active_only: 'true', search: '10.0',
    }));
    // Typing asks once, not once for each letter.
    expect(asked().filter((query) => query.search)).toHaveLength(1);
  });

  it('loads more below what is there, and says when nothing is left', async () => {
    fetchMock.mockImplementation(async (url) => (String(url).includes('cursor=') ? page([entry(2)]) : page([entry(1)], 'place|1')));
    render(<DeviceIpHistoryTab deviceId="d1" />);
    await row(1);
    expect(screen.getByTestId('ip-history-count')).toHaveTextContent('1+');
    await userEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await row(2);
    await row(1);
    expect(asked().at(-1)).toEqual({ limit: '50', cursor: 'place|1' });
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
    expect(screen.getByTestId('ip-history-count')).toHaveTextContent(/^2$/);
  });

  it('keeps the rows when more of them cannot be loaded, and tries again', async () => {
    let fails = true;
    fetchMock.mockImplementation(async (url) => {
      if (!String(url).includes('cursor=')) return page([entry(1)], 'place|1');
      return fails ? answer({ error: 'no' }, 500) : page([entry(2)]);
    });
    render(<DeviceIpHistoryTab deviceId="d1" />);
    await row(1);
    await userEvent.click(screen.getByRole('button', { name: 'Load more' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('More entries could not be loaded.');
    await row(1);
    fails = false;
    await userEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await row(2);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('drops more rows that arrive after the filter changed', async () => {
    let late!: (response: Response) => void;
    fetchMock.mockImplementation((url) => {
      if (String(url).includes('cursor=')) return new Promise<Response>((resolve) => { late = resolve; });
      return Promise.resolve(String(url).includes('active_only') ? page([entry(3)], 'place|3') : page([entry(1)], 'place|1'));
    });
    render(<DeviceIpHistoryTab deviceId="d1" />);
    await row(1);
    await userEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Active only' }));
    await row(3);
    await act(async () => late(page([entry(2)])));
    noRow(2);
    expect(screen.getByRole('button', { name: 'Load more' })).toBeEnabled();
  });

  it('no active address is not "no history": it says so and offers the way out', async () => {
    fetchMock.mockImplementation(async (url) => page(String(url).includes('active_only') ? [] : [entry(1, { isActive: false })]));
    render(<DeviceIpHistoryTab deviceId="d1" />);
    await row(1);
    expect(screen.queryByRole('button', { name: 'Clear filters' })).toBeNull();
    await userEvent.click(screen.getByRole('checkbox', { name: 'Active only' }));
    expect(await screen.findByText('No active IP address. Turn off "Active only" to see earlier ones.')).toBeVisible();
    expect(screen.queryByText('No IP history reported yet.')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    await row(1);
    expect(screen.getByRole('checkbox', { name: 'Active only' })).not.toBeChecked();
  });

  it('tells a filter without a match from a device without a history', async () => {
    fetchMock.mockImplementation(async () => page([]));
    render(<DeviceIpHistoryTab deviceId="d1" />);
    expect(await screen.findByText('No IP history reported yet.')).toBeVisible();
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Assignment' }), 'vpn');
    expect(await screen.findByText('No IP assignments match your filters.')).toBeVisible();
  });

  it('an error stands below the filters, and Retry reads again with them', async () => {
    let fails = true;
    fetchMock.mockImplementation(async () => (fails ? answer({}, 500) : page([entry(1)])));
    render(<DeviceIpHistoryTab deviceId="d1" />);
    expect(await screen.findByTestId('ip-history-error')).toHaveTextContent('Failed to fetch IP history');
    await userEvent.click(screen.getByRole('checkbox', { name: 'Active only' }));
    await screen.findByTestId('ip-history-error');
    fails = false;
    await userEvent.click(screen.getByRole('button', { name: /try again|retry/i }));
    await row(1);
    expect(asked().at(-1)).toEqual({ limit: '50', active_only: 'true' });
    expect(screen.getByRole('checkbox', { name: 'Active only' })).toBeChecked();
  });

  it('another device starts with its own history', async () => {
    fetchMock.mockImplementation(async (url) => page(String(url).startsWith('/devices/d2/') ? [entry(2)] : [entry(1)]));
    const { rerender } = render(<DeviceIpHistoryTab deviceId="d1" />);
    await row(1);
    rerender(<DeviceIpHistoryTab deviceId="d2" />);
    await row(2);
    noRow(1);
  });
});
