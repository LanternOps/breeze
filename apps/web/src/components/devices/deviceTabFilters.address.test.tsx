/** What is filtered on Activities, Change history and Event log stands in the address, so a reload and a sent link show the same rows. */
import '@/lib/i18n';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useEffect, useMemo, useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { deviceEventLogHash, eventLogFilterFromHash } from '@/lib/deviceEventLogLink';
import { fetchWithAuth } from '../../stores/auth';
import { DEFAULT_REQUEST_TIMEOUT_MS } from '../../lib/cancellableRequest';
import DeviceChangeHistoryTab from './DeviceChangeHistoryTab';
import DeviceEventLogViewer from './DeviceEventLogViewer';
import DeviceLogsTab from './DeviceLogsTab';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));

const request = vi.mocked(fetchWithAuth);
const lastQuery = () => new URLSearchParams(String(request.mock.lastCall![0]).split('?')[1]);
const answer = (total = 0) =>
  request.mockImplementation(async (url) => {
    const page = Number(new URLSearchParams(String(url).split('?')[1]).get('page') ?? 1);
    return Response.json({ data: [], changes: [], hasMore: false, nextCursor: null, pagination: { page, limit: 50, total } });
  });

beforeEach(() => {
  vi.clearAllMocks();
  window.location.hash = '';
  answer();
});

describe('Activities', () => {
  it('goes back from a page past the end to the last one', async () => {
    answer(120);
    window.location.hash = '#activities&actPage=80';
    render(<DeviceEventLogViewer deviceId="d1" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Previous page' }));
    await waitFor(() => expect(lastQuery().get('page')).toBe('3'));
    expect(window.location.hash).toBe('#activities&actPage=3');
  });

  it('keeps every filter and the search in the address, and opens with them again', async () => {
    render(<DeviceEventLogViewer deviceId="d1" />);
    fireEvent.change(screen.getByLabelText('Category'), { target: { value: 'script' } });
    fireEvent.change(screen.getByLabelText('Source'), { target: { value: 'schedule' } });
    fireEvent.click(screen.getByRole('button', { name: 'Failed' }));
    fireEvent.change(screen.getByPlaceholderText('Search activities...'), { target: { value: 'nightly, backup' } });
    await waitFor(() => expect(window.location.hash).toContain('actSearch='));
    expect(window.location.hash).toBe('#activities&actCategory=script&actSource=schedule&actResult=failure&actSearch=nightly%2C%20backup');

    cleanup();
    request.mockClear();
    render(<DeviceEventLogViewer deviceId="d1" />);
    await waitFor(() => expect(Object.fromEntries(lastQuery())).toMatchObject({
      category: 'script', initiatedBy: 'schedule', result: 'failure', search: 'nightly, backup',
    }));
    expect(screen.getByLabelText('Category')).toHaveValue('script');
    expect(screen.getByLabelText('Source')).toHaveValue('schedule');
    expect(screen.getByPlaceholderText('Search activities...')).toHaveValue('nightly, backup');
  });

  it.each([['Policy', 'policy'], ['Monitoring', 'monitoring']])('asks for the category %s by the name the server gives it', async (word, category) => {
    render(<DeviceEventLogViewer deviceId="d1" />);
    const select = screen.getByLabelText('Category');
    fireEvent.change(select, { target: { value: within(select).getByRole<HTMLOptionElement>('option', { name: word }).value } });
    await waitFor(() => expect(lastQuery().get('category')).toBe(category));
    expect(window.location.hash).toBe(`#activities&actCategory=${category}`);
  });

  it('opens on the page of its address, and starts at the first one for another filter', async () => {
    answer(200);
    window.location.hash = '#activities&actPage=3';
    render(<DeviceEventLogViewer deviceId="d1" />);
    await waitFor(() => expect(lastQuery().get('page')).toBe('3'));
    fireEvent.click(screen.getByRole('button', { name: 'Success' }));
    await waitFor(() => expect(lastQuery().get('result')).toBe('success'));
    expect(lastQuery().get('page')).toBe('1');
    expect(window.location.hash).toBe('#activities&actResult=success');
  });

  it('ignores a filter of the address that it does not offer', async () => {
    window.location.hash = '#activities&actCategory=nonsense&actResult=maybe&actSource=x&actPage=-2';
    render(<DeviceEventLogViewer deviceId="d1" />);
    await waitFor(() => expect(request).toHaveBeenCalled());
    expect(Object.fromEntries(lastQuery())).toEqual({ page: '1', limit: '50', withTotal: 'true' });
  });

  it('draws the filtered rows when the answer without the filter comes later', async () => {
    window.location.hash = '#activities&actResult=failure';
    const row = (id: string, action: string) => ({
      id, action, timestamp: new Date().toISOString(), message: '', category: 'device', result: 'success', actor: { type: 'user', name: id, email: null },
      resource: { type: 'device', id: 'd1', name: 'h' }, initiatedBy: null, details: null, errorMessage: null, ipAddress: null,
    });
    let late: (r: Response) => void = () => {};
    const body = (id: string) => Response.json({ data: [row(id, 'device.update')], pagination: { page: 1, limit: 50, total: 1 } });
    request.mockImplementation((url) => String(url).includes('result=failure')
      ? Promise.resolve(body('Filtered Ada'))
      : new Promise<Response>((resolve) => { late = resolve; }));
    render(<DeviceEventLogViewer deviceId="d1" />);
    await screen.findByText('Filtered Ada');
    await act(async () => late(body('Everybody Bob')));
    expect(screen.queryByText('Everybody Bob')).toBeNull();
    expect(screen.getByText('Filtered Ada')).toBeInTheDocument();
  });

  it('keeps the filters on the page when the read fails, so that they can be taken back', async () => {
    window.location.hash = '#activities&actCategory=script';
    request.mockImplementation(async () => Response.json({ error: 'no' }, { status: 400 }));
    render(<DeviceEventLogViewer deviceId="d1" />);
    await screen.findByTestId('device-activities-error');
    answer();
    fireEvent.change(screen.getByLabelText('Category'), { target: { value: '' } });
    await waitFor(() => expect(screen.queryByTestId('device-activities-error')).toBeNull());
    expect(window.location.hash).toBe('#activities');
  });

  it('asks once for another category from page 3, for its first page, and drops the late answer for the old one', async () => {
    window.location.hash = '#activities&actCategory=script&actPage=3';
    const row = (name: string) => ({
      id: name, action: 'device.update', timestamp: new Date().toISOString(), message: '', category: 'device', result: 'success', actor: { type: 'user', name, email: null },
      resource: { type: 'device', id: 'd1', name: 'h' }, initiatedBy: null, details: null, errorMessage: null, ipAddress: null,
    });
    const body = (name: string, page: number) => Response.json({ data: [row(name)], pagination: { page, limit: 50, total: 101 } });
    let late: (r: Response) => void = () => {};
    request.mockImplementation((url) => {
      const query = new URLSearchParams(String(url).split('?')[1]);
      return query.get('category') === 'script' && query.get('page') === '3'
        ? new Promise<Response>((resolve) => { late = resolve; })
        : Promise.resolve(body('New Ada', 1));
    });
    render(<DeviceEventLogViewer deviceId="d1" />);
    await waitFor(() => expect(lastQuery().get('page')).toBe('3'));
    const oldRead = request.mock.lastCall![1]?.signal;
    request.mockClear();
    fireEvent.change(screen.getByLabelText('Category'), { target: { value: 'patch' } });
    await screen.findByText('New Ada');
    expect(request.mock.calls.map(([url]) => String(url))).toEqual(['/devices/d1/events?page=1&limit=50&withTotal=true&category=patch']);
    expect(oldRead?.aborted).toBe(true);
    await act(async () => late(body('Old Bob', 3)));
    expect(screen.queryByText('Old Bob')).toBeNull();
    expect(screen.getByText('New Ada')).toBeInTheDocument();
  });
});

describe('Activities that could not be read', () => {
  const failure = () => Response.json({ error: 'server says no' }, { status: 500 });

  it('says so in the card of the list, without a total or pages, and the filters stay', async () => {
    window.location.hash = '#activities&actCategory=script&actSearch=backup&actPage=2';
    request.mockImplementation(async () => failure());
    render(<DeviceEventLogViewer deviceId="d1" />);
    const error = await screen.findByTestId('device-activities-error');
    expect(screen.getByTestId('device-activities-list')).toContainElement(error);
    expect(screen.getByLabelText('Category')).toHaveValue('script');
    expect(screen.getByPlaceholderText('Search activities...')).toHaveValue('backup');
    expect(screen.queryByTestId('event-log-total')).toBeNull();
    expect(screen.queryByTestId('event-log-pagination-status')).toBeNull();
    expect(screen.queryByText('No activities match the current filters.')).toBeNull();
  });

  it('gives up on a server that never answers, and offers Retry', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      // As the real function: with a signal of the caller's own, that one alone ends the request.
      request.mockImplementation((_url, init) => new Promise((_resolve, reject) => {
        init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason));
      }));
      render(<DeviceEventLogViewer deviceId="d1" />);
      await waitFor(() => expect(request).toHaveBeenCalled());
      await act(async () => vi.advanceTimersByTimeAsync(DEFAULT_REQUEST_TIMEOUT_MS - 1_000));
      expect(screen.queryByTestId('device-activities-error-retry')).toBeNull();
      await act(async () => vi.advanceTimersByTimeAsync(1_000));
      expect(await screen.findByTestId('device-activities-error-retry')).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows at once that Retry reads again, and keeps the focus in the list', async () => {
    request.mockImplementation(async () => failure());
    render(<DeviceEventLogViewer deviceId="d1" />);
    const retry = await screen.findByTestId('device-activities-error-retry');
    request.mockImplementation(() => new Promise(() => {}));
    retry.focus();
    fireEvent.click(retry);
    // Without the usual wait before a loading state.
    expect(screen.getByRole('status', { name: 'Loading activities...' })).toBeInTheDocument();
    expect(screen.queryByTestId('device-activities-error')).toBeNull();
    await waitFor(() => expect(screen.getByTestId('device-activities-list')).toContainElement(document.activeElement as HTMLElement));
  });
});

describe('Change history', () => {
  it('keeps both filters in the address, and opens with them again', async () => {
    render(<DeviceChangeHistoryTab deviceId="d1" />);
    fireEvent.change(await screen.findByLabelText('Type'), { target: { value: 'service' } });
    fireEvent.change(await screen.findByLabelText('Action'), { target: { value: 'removed' } });
    expect(window.location.hash).toBe('#change-history&changeType=service&changeAction=removed');
    cleanup();
    request.mockClear();
    render(<DeviceChangeHistoryTab deviceId="d1" />);
    await waitFor(() => expect(Object.fromEntries(lastQuery())).toMatchObject({ changeType: 'service', changeAction: 'removed' }));
    expect(await screen.findByLabelText('Type')).toHaveValue('service');
  });

  it('ignores a filter of the address that it does not offer', async () => {
    window.location.hash = '#change-history&changeType=nonsense';
    render(<DeviceChangeHistoryTab deviceId="d1" />);
    await waitFor(() => expect(request).toHaveBeenCalled());
    expect(lastQuery().has('changeType')).toBe(false);
  });
});

describe('Event log', () => {
  const from = '2026-09-24T00:00:00.000Z';
  const to = '2026-10-24T12:30:00.000Z';
  const reopen = () => {
    cleanup();
    request.mockClear();
    // What the record hands over after a reload.
    render(<DeviceLogsTab deviceId="d1" osType="linux" linkedFilter={eventLogFilterFromHash(window.location.hash)} />);
  };

  it('keeps level, category, source and both times in the address, and opens with them again', async () => {
    render(<DeviceLogsTab deviceId="d1" osType="linux" />);
    fireEvent.change(screen.getByTestId('device-logs-level-select'), { target: { value: 'error' } });
    fireEvent.change(screen.getByTestId('device-logs-category-select'), { target: { value: 'system' } });
    fireEvent.change(screen.getByTestId('device-logs-start-date'), { target: { value: '2026-10-01T18:00' } });
    fireEvent.change(screen.getByTestId('device-logs-end-date'), { target: { value: '2026-10-01T23:30' } });
    fireEvent.change(screen.getByTestId('device-logs-source-input'), { target: { value: 'sshd' } });
    await waitFor(() => expect(window.location.hash).toContain('logSource=sshd'));
    await waitFor(() => expect(lastQuery().get('source')).toBe('sshd'));
    const sent = lastQuery().toString();
    // A moment, not a wall time: a colleague in another time zone sees the same rows.
    expect(lastQuery().get('startDate')).toBe(new Date('2026-10-01T18:00').toISOString());

    reopen();
    await waitFor(() => expect(lastQuery().toString()).toBe(sent));
    expect(screen.getByTestId('device-logs-level-select')).toHaveValue('error');
    expect(screen.getByTestId('device-logs-source-input')).toHaveValue('sshd');
    expect(screen.getByTestId('device-logs-start-date')).toHaveValue('2026-10-01T18:00');
  });

  it('keeps the sources and the window of a link when another filter is added, also after a reload', async () => {
    window.location.hash = `#${deviceEventLogHash({ sources: ['EventLog', 'Ntfs, old'], from, to })}`;
    render(<DeviceLogsTab deviceId="d1" linkedFilter={eventLogFilterFromHash(window.location.hash)} />);
    await waitFor(() => expect(request).toHaveBeenCalled());
    fireEvent.change(screen.getByTestId('device-logs-level-select'), { target: { value: 'critical' } });
    await waitFor(() => expect(lastQuery().get('level')).toBe('critical'));
    const sent = lastQuery().toString();
    expect(lastQuery().getAll('source')).toEqual(['EventLog', 'Ntfs, old']);
    expect(lastQuery().get('startDate')).toBe(from);
    expect(lastQuery().get('endDate')).toBe(to);
    expect(eventLogFilterFromHash(window.location.hash)).toBeUndefined();

    reopen();
    await waitFor(() => expect(lastQuery().toString()).toBe(sent));
  });

  it('returns to the link by one step back after several edits', async () => {
    // Hands the filter over as the record does: read again whenever the address changes.
    function Host() {
      const [hash, setHash] = useState(window.location.hash);
      useEffect(() => {
        const read = () => setHash(window.location.hash);
        window.addEventListener('hashchange', read);
        return () => window.removeEventListener('hashchange', read);
      }, []);
      const linked = useMemo(() => eventLogFilterFromHash(hash), [hash]);
      return <DeviceLogsTab deviceId="d1" linkedFilter={linked} />;
    }
    const link = `#${deviceEventLogHash({ sources: ['Ntfs'], from, to })}`;
    window.location.hash = link;
    render(<Host />);
    await waitFor(() => expect(lastQuery().get('source')).toBe('Ntfs'));
    const entries = window.history.length;
    fireEvent.change(screen.getByTestId('device-logs-level-select'), { target: { value: 'critical' } });
    await waitFor(() => expect(lastQuery().get('level')).toBe('critical'));
    fireEvent.change(screen.getByTestId('device-logs-category-select'), { target: { value: 'system' } });
    await waitFor(() => expect(lastQuery().get('category')).toBe('system'));
    expect(screen.queryByTestId('device-logs-linked-filter')).toBeNull();
    expect(window.history.length).toBe(entries + 1);

    window.history.back();
    expect(await screen.findByTestId('device-logs-linked-filter')).toBeInTheDocument();
    expect(window.location.hash).toBe(link);
    await waitFor(() => expect(Object.fromEntries(lastQuery())).toEqual({ page: '1', limit: '50', source: 'Ntfs', startDate: from, endDate: to }));
  });

  it('opens on the page of its address, and can leave a page that is not there any more', async () => {
    answer(20);
    window.location.hash = '#eventlog&logPage=4';
    render(<DeviceLogsTab deviceId="d1" />);
    await waitFor(() => expect(lastQuery().get('page')).toBe('4'));
    fireEvent.click(await screen.findByRole('button', { name: 'Previous page' }));
    await waitFor(() => expect(lastQuery().get('page')).toBe('1'));
    expect(window.location.hash).toBe('#eventlog');
  });

  it('keeps the filters on the page when a category is refused', async () => {
    window.location.hash = '#eventlog&logCategory=security';
    request.mockImplementation(async (url) => String(url).includes('category=security')
      ? Response.json({ error: 'not yours' }, { status: 403 })
      : Response.json({ data: [], pagination: { total: 0 } }));
    render(<DeviceLogsTab deviceId="d1" />);
    await screen.findByTestId('device-logs-error');
    fireEvent.click(screen.getByTestId('device-logs-clear-filters'));
    await waitFor(() => expect(screen.queryByTestId('device-logs-error')).toBeNull());
    expect(window.location.hash).toBe('#eventlog');
  });

  it('ignores what the address cannot mean', async () => {
    window.location.hash = '#eventlog&logLevel=loud&logCategory=x&logFrom=yesterday&logPage=zero';
    render(<DeviceLogsTab deviceId="d1" />);
    await waitFor(() => expect(request).toHaveBeenCalled());
    expect(Object.fromEntries(lastQuery())).toEqual({ page: '1', limit: '50' });
  });
});
