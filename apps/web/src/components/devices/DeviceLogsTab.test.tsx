import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import DeviceLogsTab from './DeviceLogsTab';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
}));

const fetchWithAuthMock = vi.mocked(fetchWithAuth);

function makeResponse(payload: unknown, ok = true): Response {
  return {
    ok,
    status: ok ? 200 : 500,
    json: vi.fn().mockResolvedValue(payload),
  } as unknown as Response;
}

describe('DeviceLogsTab', () => {
  beforeEach(() => {
    fetchWithAuthMock.mockReset();
    fetchWithAuthMock.mockResolvedValue(
      makeResponse({ data: [], pagination: { total: 0 } }),
    );
  });

  // #7158: the start/end datetime-local inputs had a sibling <label> that
  // was never linked via htmlFor, so they had no accessible name.
  it('links the start and end date labels to their inputs', async () => {
    render(<DeviceLogsTab deviceId="device-1" />);

    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalled());

    expect(screen.getByLabelText('Start Date')).toBeInTheDocument();
    expect(screen.getByLabelText('End Date')).toBeInTheDocument();
  });

  it.each([['Level', 'device-logs-level-select'], ['Category', 'device-logs-category-select']])('names the filter %s', async (name, testId) => {
    render(<DeviceLogsTab deviceId="device-1" />);
    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalled());
    expect(screen.getByRole('combobox', { name })).toBe(screen.getByTestId(testId));
  });

  it.each([null, {}, { eventId: 1058, logName: 'System' }])(
    'expands the complete message and collapses it again with details %j',
    async (details) => {
      const user = userEvent.setup();
      const message = `Group policy processing failed. ${'Additional diagnostic information. '.repeat(30)}\n${'x'.repeat(300)}\nEnd of error message.`;
      fetchWithAuthMock.mockResolvedValue(makeResponse({
        data: [{
          id: 'log-1',
          deviceId: 'device-1',
          timestamp: '2026-10-21T08:00:00Z',
          level: 'error',
          category: 'system',
          source: 'Microsoft-Windows-GroupPolicy',
          eventId: '1058',
          message,
          details,
          createdAt: '2026-10-21T08:00:00Z',
        }],
        pagination: { total: 1 },
      }));

      render(<DeviceLogsTab deviceId="device-1" />);
      const entry = await screen.findByTestId('device-log-entry-log-1');
      const messageElement = screen.getByText((_, element) =>
        element?.tagName === 'P' && element.textContent === message,
      );
      expect(entry).toHaveAttribute('aria-expanded', 'false');
      expect(messageElement).toHaveClass('truncate');

      await user.click(entry);

      expect(entry).toHaveAttribute('aria-expanded', 'true');
      expect(messageElement).not.toHaveClass('truncate');
      expect(messageElement).toHaveClass('whitespace-pre-wrap', '[overflow-wrap:anywhere]');
      expect(messageElement.textContent).toBe(message);
      if (details) {
        expect(entry.querySelector('pre')?.textContent).toBe(JSON.stringify(details, null, 2));
      } else {
        expect(entry.querySelector('pre')).toBeNull();
      }

      // Clicking focuses the native button; keyboard users can toggle it too.
      await user.keyboard('{Enter}');

      expect(entry).toHaveAttribute('aria-expanded', 'false');
      expect(messageElement).toHaveClass('truncate');
      expect(entry.querySelector('pre')).toBeNull();
    },
  );

  it('Next waits after a change of a filter until the answer that counts the new list', async () => {
    const user = userEvent.setup();
    let answer!: (response: Response) => void;
    fetchWithAuthMock.mockImplementation(async (url) => (String(url).includes('level=error')
      ? new Promise<Response>((resolve) => { answer = resolve; })
      : makeResponse({ data: [], pagination: { total: 160 } })));
    render(<DeviceLogsTab deviceId="device-1" />);
    await user.selectOptions(screen.getByTestId('device-logs-level-select'), 'error');
    await waitFor(() => expect(answer).toBeDefined());
    const next = screen.getByRole('button', { name: 'Next page' });
    await user.click(next);
    expect(next).toHaveFocus();
    expect(next).toHaveAttribute('aria-disabled', 'true');
    expect(fetchWithAuthMock.mock.calls.some(([url]) => /page=2/.test(String(url)))).toBe(false);

    answer(makeResponse({ data: [], pagination: { total: 160 } }));
    await waitFor(() => expect(next).not.toHaveAttribute('aria-disabled'));
    // Within one list it does not wait for the page before.
    fetchWithAuthMock.mockImplementation(() => new Promise<Response>(() => {}));
    await user.click(next);
    await user.click(next);
    expect(fetchWithAuthMock.mock.calls.some(([url]) => /page=3/.test(String(url)))).toBe(true);
  });

  it('Next on the last page keeps the focus, looks switched off and does nothing', async () => {
    window.location.hash = '#eventlog';
    fetchWithAuthMock.mockImplementation(async () => makeResponse({ data: [], pagination: { total: 60 } }));
    render(<DeviceLogsTab deviceId="device-1" />);
    const next = await screen.findByRole('button', { name: 'Next page' });
    expect(screen.getByRole('button', { name: 'Previous page' })).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(next);
    await waitFor(() => expect(String(fetchWithAuthMock.mock.lastCall![0])).toContain('page=2'));
    await screen.findByText(/^No device logs/);
    expect(next).toHaveFocus();
    expect(next).toBeEnabled();
    expect(next).toHaveAttribute('aria-disabled', 'true');
    const reads = fetchWithAuthMock.mock.calls.length;
    await userEvent.click(next);
    expect(fetchWithAuthMock).toHaveBeenCalledTimes(reads);
    window.location.hash = '';
  });

  describe('a page that cannot be read', () => {
    const row = (id: string) => ({
      id, deviceId: 'device-1', timestamp: '2026-10-21T08:00:00Z', level: 'error', category: 'system',
      source: 'disk', eventId: null, message: `Entry ${id}`, details: null, createdAt: '2026-10-21T08:00:00Z',
    });
    beforeEach(() => { window.location.hash = '#eventlog'; });

    it('leaves the rows and the pager of the last one, with Retry above them', async () => {
      let fails = true;
      fetchWithAuthMock.mockImplementation(async (url) => {
        const page = new URL(String(url), 'http://x').searchParams.get('page');
        if (page === '2' && fails) return makeResponse({}, false);
        return makeResponse({ data: [row(`of page ${page}`)], pagination: { total: 120 } });
      });
      render(<DeviceLogsTab deviceId="device-1" />);
      const next = await screen.findByRole('button', { name: 'Next page' });
      await userEvent.click(next);
      expect(await screen.findByTestId('device-logs-page-error')).toHaveTextContent('Page 2 could not be loaded. Page 1 is still shown.');
      expect(screen.getByText('Entry of page 1')).toBeInTheDocument();
      expect(screen.getByText('1 / 3')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Next page' })).toBe(next);
      expect(next).toHaveFocus();
      const reads = fetchWithAuthMock.mock.calls.length;
      await userEvent.click(next);
      await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalledTimes(reads + 1));
      await waitFor(() => expect(next).not.toHaveAttribute('aria-disabled'));
      expect(next).toHaveFocus();
      fails = false;
      await userEvent.click(screen.getByTestId('device-logs-page-retry'));
      expect(await screen.findByText('Entry of page 2')).toBeInTheDocument();
      expect(screen.queryByTestId('device-logs-page-error')).toBeNull();
      expect(document.body).not.toHaveFocus();
    });

    it('takes the rows away when the server refuses it, or when the filter is another one', async () => {
      let status = 403;
      fetchWithAuthMock.mockImplementation(async (url) => (/page=2|level=error/.test(String(url))
        ? { ok: false, status, json: async () => ({}) } as unknown as Response
        : makeResponse({ data: [row('a')], pagination: { total: 120 } })));
      render(<DeviceLogsTab deviceId="device-1" />);
      await userEvent.click(await screen.findByRole('button', { name: 'Next page' }));
      await screen.findByTestId('device-logs-error');
      expect(screen.queryByText('Entry a')).toBeNull();
      status = 500;
      fireEvent.change(screen.getByTestId('device-logs-level-select'), { target: { value: 'error' } });
      await screen.findByTestId('device-logs-error');
      expect(screen.queryByText('Entry a')).toBeNull();
      expect(screen.queryByTestId('device-logs-page-error')).toBeNull();
    });
  });

  describe('the time fields of a device in another time zone', () => {
    // No zone of a test run: +5:45, and one whose clock changes.
    const KATHMANDU = 'Asia/Kathmandu';
    const NEW_YORK = 'America/New_York';
    const lastParams = () => new URL(String(fetchWithAuthMock.mock.lastCall![0]), 'http://x').searchParams;
    const field = (name: string) => screen.getByLabelText<HTMLInputElement>(name);
    const type = (name: string, value: string) => fireEvent.change(field(name), { target: { value } });

    beforeEach(() => { window.location.hash = '#eventlog'; });

    it('reads what is typed as the time of the device, and keeps the moment in the address', async () => {
      render(<DeviceLogsTab deviceId="device-1" timezone={KATHMANDU} />);
      type('Start Date', '2026-10-21T08:00');
      type('End Date', '2026-10-21T09:30');
      await waitFor(() => expect(lastParams().get('endDate')).toBe('2026-10-21T03:45:00.000Z'));
      expect(lastParams().get('startDate')).toBe('2026-10-21T02:15:00.000Z');
      const address = new URLSearchParams(window.location.hash.replace('#eventlog&', ''));
      expect(address.get('logFrom')).toBe('2026-10-21T02:15:00.000Z');
      expect(field('Start Date')).toHaveValue('2026-10-21T08:00');
      expect(field('End Date')).toHaveValue('2026-10-21T09:30');
    });

    it('shows the moments of a link in the time in which the rows are written', async () => {
      window.location.hash = '#eventlog&logFrom=2026-10-21T02%3A15%3A00.000Z';
      fetchWithAuthMock.mockResolvedValue(makeResponse({
        data: [{
          id: 'log-1', deviceId: 'device-1', timestamp: '2026-10-21T02:15:00Z', level: 'info', category: 'system',
          source: 'disk', eventId: null, message: 'm', details: null, createdAt: '2026-10-21T02:15:00Z',
        }],
        pagination: { total: 1 },
      }));
      render(<DeviceLogsTab deviceId="device-1" timezone={KATHMANDU} />);
      await waitFor(() => expect(field('Start Date')).toHaveValue('2026-10-21T08:00'));
      expect(await screen.findByTestId('device-log-entry-log-1')).toHaveTextContent(/8:00/);
      expect(lastParams().get('startDate')).toBe('2026-10-21T02:15:00.000Z');
    });

    it.each([
      // The clock goes from 02:00 to 03:00 on this day, and back from 02:00 to 01:00 on the other.
      ['before the clock goes forward', '2026-03-08T01:59', '2026-03-08T06:59:00.000Z', '2026-03-08T01:59'],
      ['after it went forward', '2026-03-08T03:00', '2026-03-08T07:00:00.000Z', '2026-03-08T03:00'],
      ['in the hour that does not exist', '2026-03-08T02:30', '2026-03-08T07:30:00.000Z', '2026-03-08T03:30'],
      ['before it goes back', '2026-11-01T00:30', '2026-11-01T04:30:00.000Z', '2026-11-01T00:30'],
      ['in the hour that comes twice', '2026-11-01T01:30', '2026-11-01T05:30:00.000Z', '2026-11-01T01:30'],
      ['after it went back', '2026-11-01T02:00', '2026-11-01T07:00:00.000Z', '2026-11-01T02:00'],
    ])('on a day on which the clock changes: %s', async (_name, typed, moment, shown) => {
      render(<DeviceLogsTab deviceId="device-1" timezone={NEW_YORK} />);
      type('Start Date', typed);
      await waitFor(() => expect(lastParams().get('startDate')).toBe(moment));
      expect(field('Start Date')).toHaveValue(shown);
    });

    it('keeps a year while it is typed', async () => {
      render(<DeviceLogsTab deviceId="device-1" timezone={NEW_YORK} />);
      for (const year of ['0002', '0020', '0202', '2026']) {
        type('Start Date', `${year}-10-21T08:00`);
        expect(field('Start Date')).toHaveValue(`${year}-10-21T08:00`);
      }
    });

    it.each([['ahead of UTC', KATHMANDU], ['behind UTC', NEW_YORK]])('takes the last day that the field allows, in a zone %s', async (_name, timezone) => {
      render(<DeviceLogsTab deviceId="device-1" timezone={timezone} />);
      type('End Date', '9999-12-31T23:59');
      await waitFor(() => expect(lastParams().has('endDate')).toBe(true));
      expect(field('End Date')).toHaveValue('9999-12-31T23:59');
    });

    it('says which zone that is, also to a screen reader', () => {
      render(<DeviceLogsTab deviceId="device-1" timezone={KATHMANDU} />);
      const text = 'Times are in the time zone of the device: Asia/Kathmandu';
      expect(screen.getByText(text)).toBeInTheDocument();
      expect(field('Start Date')).toHaveAccessibleDescription(text);
      expect(field('End Date')).toHaveAccessibleDescription(text);
    });

    it.each([
      ['the browser', 'Asia/Calcutta', 'Asia/Kolkata'],
      ['the device', 'Asia/Kolkata', 'Asia/Calcutta'],
    ])('names no other zone when only %s says the former name of the same one', (_name, browserZone, timezone) => {
      const browser = vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions')
        .mockReturnValue({ timeZone: browserZone } as Intl.ResolvedDateTimeFormatOptions);
      try {
        render(<DeviceLogsTab deviceId="device-1" timezone={timezone} />);
        expect(screen.queryByText(/time zone of the device/)).toBeNull();
        expect(field('Start Date')).not.toHaveAccessibleDescription();
      } finally {
        browser.mockRestore();
      }
    });

    it.each([
      ['unknown', undefined],
      ['that of the browser', Intl.DateTimeFormat().resolvedOptions().timeZone],
      ['a name that is no time zone', 'Pacific Standard Time'],
    ])('with a zone that is %s, reads them in the time of the browser and names none', async (_name, timezone) => {
      render(<DeviceLogsTab deviceId="device-1" timezone={timezone} />);
      type('Start Date', '2026-10-21T08:00');
      await waitFor(() => expect(lastParams().get('startDate')).toBe(new Date('2026-10-21T08:00').toISOString()));
      expect(field('Start Date')).toHaveValue('2026-10-21T08:00');
      expect(screen.queryByText(/time zone of the device/)).toBeNull();
    });
  });
});
