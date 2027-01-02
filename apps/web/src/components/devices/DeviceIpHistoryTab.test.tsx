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
    expect(screen.getByRole('columnheader', { name: 'First Seen' })).toHaveAttribute('aria-sort', 'descending');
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
    expect(screen.getByRole('button', { name: 'Load more' })).not.toHaveAttribute('aria-disabled', 'true');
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

  const box = () => screen.getByRole('textbox');
  const rowsAreBeingRead = () => screen.queryByTestId('ip-history-rows')?.getAttribute('aria-busy') === 'true';

  it('judges the rows by the search they were asked with, until those of the new one are there', async () => {
    fetchMock.mockImplementation(async (url) => (String(url).includes('search=') ? page([]) : page([entry(1)], 'place|1')));
    render(<DeviceIpHistoryTab deviceId="d1" />);
    await row(1);
    expect(rowsAreBeingRead()).toBe(false);
    fireEvent.change(box(), { target: { value: 'nothing' } });
    // The old rows still stand there: they are being read again, and nothing goes on behind them.
    await row(1);
    expect(rowsAreBeingRead()).toBe(true);
    const more = screen.getByRole('button', { name: 'Load more' });
    expect(more).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(more);
    expect(asked().filter((query) => query.cursor)).toHaveLength(0);
    expect(await screen.findByText('No IP assignments match your filters.')).toBeVisible();
    expect(rowsAreBeingRead()).toBe(false);

    fireEvent.change(box(), { target: { value: '' } });
    expect(screen.queryByText('No IP history reported yet.')).toBeNull();
    expect(screen.getByText('No IP assignments match your filters.')).toBeInTheDocument();
    expect(rowsAreBeingRead()).toBe(true);
    await row(1);
    expect(rowsAreBeingRead()).toBe(false);
  });

  it('"Active only" on a device without any history speaks of no earlier addresses', async () => {
    fetchMock.mockImplementation(async () => answer({ data: [], nextCursor: null, interfaces: [] }));
    render(<DeviceIpHistoryTab deviceId="d1" />);
    await screen.findByText('No IP history reported yet.');
    await userEvent.click(screen.getByRole('checkbox', { name: 'Active only' }));
    await waitFor(() => expect(asked().at(-1)).toHaveProperty('active_only'));
    expect(await screen.findByText('No IP history reported yet.')).toBeVisible();
    expect(screen.queryByText(/to see earlier ones/)).toBeNull();
  });

  it('offers the interfaces of the rows on screen when the list is cut, and says that it is', async () => {
    const cut = (data: unknown[], nextCursor: string | null) => answer({ data, nextCursor, interfaces: ['eth0'], interfacesTruncated: true });
    fetchMock.mockImplementation(async (url) => (String(url).includes('cursor=')
      ? answer({ data: [entry(2, { interfaceName: 'veth999' })], nextCursor: null })
      : cut([entry(1, { interfaceName: 'veth500' })], 'place|1')));
    render(<DeviceIpHistoryTab deviceId="d1" />);
    await row(1);
    const offered = () => [...screen.getByRole('combobox', { name: 'Interface' }).querySelectorAll('option')].map((o) => o.textContent);
    expect(offered()).toEqual(['All Interfaces', 'eth0', 'veth500']);
    await userEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await row(2);
    expect(offered()).toEqual(['All Interfaces', 'eth0', 'veth500', 'veth999']);
    expect(screen.getByText('This device has too many interfaces to list them all. Use the search to find the others.')).toBeVisible();
  });

  it('does not speak of a cut list when every interface is in it', async () => {
    fetchMock.mockImplementation(async () => page([entry(1)]));
    render(<DeviceIpHistoryTab deviceId="d1" />);
    await row(1);
    expect(screen.queryByText(/too many interfaces/)).toBeNull();
  });

  it.each([[403, 'ip-history-denied'], [404, 'ip-history-error']])('"Load more" that is refused (%i) looks like a first read that is refused', async (status, state) => {
    let refuses = true;
    fetchMock.mockImplementation(async (url) => (refuses && String(url).includes('cursor=') ? answer({ error: 'no' }, status) : page([entry(1)], 'place|1')));
    render(<DeviceIpHistoryTab deviceId="d1" />);
    await row(1);
    await userEvent.click(screen.getByRole('button', { name: 'Load more' }));
    expect(await screen.findByTestId(state)).toBeVisible();
    noRow(1);
    expect(screen.queryByTestId('ip-history-count')).toBeNull();
    expect(screen.queryByText('More entries could not be loaded.')).toBeNull();
    expect(screen.queryByRole('button', { name: /load more|try again|retry/i })).toBeNull();
    // Access can come back: Refresh reads from the start.
    refuses = false;
    await userEvent.click(screen.getByRole('button', { name: /Refresh/ }));
    await row(1);
    expect(screen.queryByTestId(state)).toBeNull();
  });

  describe('with the keyboard', () => {
    const heading = () => screen.getByRole('heading', { name: 'IP Assignment History' });

    it('"Load more" keeps the focus while it loads and while there is more, and takes no second press', async () => {
      let answers: ((response: Response) => void)[] = [];
      fetchMock.mockImplementation((url) => (String(url).includes('cursor=')
        ? new Promise<Response>((resolve) => { answers.push(resolve); })
        : Promise.resolve(page([entry(1)], 'place|1'))));
      const user = userEvent.setup();
      render(<DeviceIpHistoryTab deviceId="d1" />);
      await row(1);
      const more = screen.getByTestId('ip-history-load-more');
      more.focus();
      await user.keyboard('{Enter}{Enter}');
      expect(more).toHaveFocus();
      expect(more).not.toBeDisabled();
      expect(answers).toHaveLength(1);
      await act(async () => answers[0]!(page([entry(2)], 'place|2')));
      await row(2);
      expect(more).toHaveFocus();
      // The last page: the button goes, and the focus is not left on the page's body.
      await user.keyboard('{Enter}');
      await act(async () => answers[1]!(page([entry(3)])));
      await row(3);
      expect(screen.queryByTestId('ip-history-load-more')).toBeNull();
      await waitFor(() => expect(heading()).toHaveFocus());
    });

    it('"Clear filters" gives the focus to the heading', async () => {
      fetchMock.mockImplementation(async () => page([entry(1)]));
      const user = userEvent.setup();
      render(<DeviceIpHistoryTab deviceId="d1" />);
      await row(1);
      await user.click(screen.getByRole('checkbox', { name: 'Active only' }));
      screen.getByRole('button', { name: 'Clear filters' }).focus();
      await user.keyboard('{Enter}');
      expect(screen.queryByRole('button', { name: 'Clear filters' })).toBeNull();
      await waitFor(() => expect(heading()).toHaveFocus());
    });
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
