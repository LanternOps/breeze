import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n, loadLocale } from '@/lib/i18n';
import LogSearch from './LogSearch';
import { fetchWithAuth } from '../../stores/auth';
import { tableScreen } from '../shared/history/tableScreen.testUtils';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn(), useAuthStore: (select: (s: unknown) => unknown) => select({ tokens: { accessToken: `x.${btoa(JSON.stringify({ scope: 'partner' }))}.x` } }) }));
const session = vi.hoisted(() => ({ denied: [] as string[] }));
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: (resource: string) => !session.denied.includes(resource) }) }));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector: (s: unknown) => unknown) => selector({ currentOrgId: null, organizations: [] }),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const HOUR = 60 * 60 * 1000;
const SAVED_ID = '75c55207-b3b4-462f-848b-fdd9e849e56d';

const response = (payload: unknown, ok = true) => ({ ok, json: async () => payload }) as unknown as Response;
const row = (id: string) => ({
  log: { id, timestamp: '2026-02-08T10:00:00.000Z', level: 'error', category: 'system', source: 'kernel', eventId: null, message: `Message ${id}`, deviceId: 'dev-1' },
  device: { id: 'dev-1', hostname: 'host-1', displayName: null, siteId: 'site-1' },
  site: { id: 'site-1', name: 'Site One' },
});
const rows = (count: number) => Array.from({ length: count }, (_, i) => row(`log-${i}`));

/** Answers each search from the queue, and the last answer from then on. */
function serve(...answers: Response[]) {
  fetchMock.mockImplementation(async (url) => {
    if (url === '/logs/queries') return response({ data: [{ id: SAVED_ID, name: 'Service failures' }] });
    return answers.length > 1 ? answers.shift()! : answers[0];
  });
}
const searches = () => fetchMock.mock.calls
  .filter(([url]) => url === '/logs/search')
  .map(([, init]) => JSON.parse(String(init?.body)));
const search = () => fireEvent.click(screen.getByRole('button', { name: 'Search Fleet Logs' }));
const setNow = (iso: string) => vi.setSystemTime(new Date(iso));

describe('LogSearch shows what was found, and nothing that was not', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/logs');
    fetchMock.mockReset();
    vi.useFakeTimers({ toFake: ['Date'] });
    setNow('2026-06-10T12:00:00.000Z');
  });
  afterEach(() => vi.useRealTimers());

  it('a failed search gives no count and no "no logs", and Retry runs it again', async () => {
    serve(response({ error: 'The search is not available' }, false), response({ results: [row('a')], total: 1, totalMode: 'exact', limit: 100 }));
    render(<LogSearch />);
    expect(await screen.findByTestId('log-search-error')).toHaveTextContent('The search is not available');
    expect(screen.queryByText('No logs matched the current filters.')).toBeNull();
    expect(screen.getByTestId('log-search-count')).toBeEmptyDOMElement();

    fireEvent.click(screen.getByTestId('log-search-error-retry'));
    expect(await tableScreen.findByText('Message a')).toBeInTheDocument();
    expect(screen.queryByTestId('log-search-error')).toBeNull();
    expect(screen.getByTestId('log-search-count')).toHaveTextContent('1 shown of 1 total');
  });

  it('a search that reaches no server says so in the words of the page, not of the browser', async () => {
    fetchMock.mockImplementation(async (url) => {
      if (url === '/logs/search') throw new TypeError('Failed to fetch');
      return response({ data: [] });
    });
    render(<LogSearch />);
    expect(await screen.findByTestId('log-search-error')).toHaveTextContent('Failed to search logs');
    expect(screen.getByTestId('log-search-error')).not.toHaveTextContent('Failed to fetch');
  });

  it('an empty answer still says that nothing matched', async () => {
    serve(response({ results: [], total: 0, totalMode: 'exact', limit: 100 }));
    render(<LogSearch />);
    expect(await screen.findByText('No logs matched the current filters.')).toBeInTheDocument();
    expect(screen.getByTestId('log-search-count')).toHaveTextContent('0 shown of 0 total');
  });

  it('marks an estimated total, and only that one', async () => {
    serve(
      response({ results: rows(2), total: 12_000, totalMode: 'estimated', limit: 100, hasMore: true }),
      response({ results: rows(2), total: 12_000, totalMode: 'exact', limit: 100, hasMore: true }),
    );
    render(<LogSearch />);
    await waitFor(() => expect(screen.getByTestId('log-search-count')).toHaveTextContent('2 shown of about 12,000 (estimate)'));
    search();
    await waitFor(() => expect(screen.getByTestId('log-search-count')).toHaveTextContent('2 shown of 12,000 total'));
  });

  it('gives no total when the estimate is only the lines read so far', async () => {
    serve(response({ results: rows(2), total: 2, totalMode: 'estimated', limit: 2, hasMore: true }));
    render(<LogSearch />);
    await waitFor(() => expect(screen.getByTestId('log-search-count')).toHaveTextContent(/^2 shown$/));
  });

  it('Search again reaches the logs written since, and a second page stays on the same time', async () => {
    serve(response({ results: rows(2), total: 9, totalMode: 'exact', limit: 2, hasMore: true }));
    render(<LogSearch />);
    await tableScreen.findByText('Message log-0');
    expect(searches()[0].timeRange).toEqual({ start: '2026-06-09T12:00:00.000Z', end: '2026-06-10T12:00:00.000Z' });

    setNow('2026-06-10T15:00:00.000Z');
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await waitFor(() => expect(searches()).toHaveLength(2));
    expect(searches()[1].timeRange).toEqual(searches()[0].timeRange);

    await waitFor(() => expect(screen.getByRole('button', { name: 'Search Fleet Logs' })).toBeEnabled());
    search();
    await waitFor(() => expect(searches()).toHaveLength(3));
    expect(searches()[2].timeRange).toEqual({ start: '2026-06-09T15:00:00.000Z', end: '2026-06-10T15:00:00.000Z' });
  });

  it('a new start keeps the moving end, and an end the user sets stays', async () => {
    serve(response({ results: [], total: 0, totalMode: 'exact', limit: 100 }));
    render(<LogSearch />);
    await screen.findByText('No logs matched the current filters.');
    expect(screen.getByLabelText('End')).toHaveAccessibleDescription('Now, until you set an end');

    fireEvent.change(screen.getByLabelText('Start'), { target: { value: '2026-06-01T08:00' } });
    await waitFor(() => expect(searches()).toHaveLength(2));
    const start = new Date('2026-06-01T08:00').toISOString();
    expect(searches()[1].timeRange).toEqual({ start, end: '2026-06-10T12:00:00.000Z' });
    expect(screen.getByTestId('log-search-range')).toHaveValue('custom');

    fireEvent.change(screen.getByLabelText('End'), { target: { value: '2026-06-05T08:00' } });
    await waitFor(() => expect(searches()).toHaveLength(3));
    setNow('2026-06-12T12:00:00.000Z');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Search Fleet Logs' })).toBeEnabled());
    search();
    await waitFor(() => expect(searches()).toHaveLength(4));
    expect(searches()[3].timeRange).toEqual({ start, end: new Date('2026-06-05T08:00').toISOString() });
    expect(screen.getByLabelText('End')).not.toHaveAccessibleDescription();
  });

  describe('saving', () => {
    const save = async () => {
      const button = screen.getByRole('button', { name: 'Save Query' });
      await waitFor(() => expect(button).toBeEnabled());
      fireEvent.click(button);
      fireEvent.change(await screen.findByLabelText('Name'), { target: { value: 'Night errors' } });
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })); });
      const post = fetchMock.mock.calls.find(([url, init]) => url === '/logs/queries' && init?.method === 'POST')!;
      return JSON.parse(String(post[1]?.body)).filters;
    };

    it('keeps a relative range as such', async () => {
      serve(response({ results: [], total: 0, limit: 100 }));
      render(<LogSearch />);
      fireEvent.change(screen.getByTestId('log-search-range'), { target: { value: '168' } });
      const filters = await save();
      expect(filters.lastHours).toBe(168);
      // Counted as the form counts.
      expect(filters.countMode).toBe('estimated');
      expect(filters).not.toHaveProperty('timeRange');
      const { start, end } = searches().at(-1).timeRange;
      expect(Date.parse(end) - Date.parse(start)).toBe(168 * HOUR);
    });

    it('keeps fixed times as they are', async () => {
      serve(response({ results: [], total: 0, limit: 100 }));
      render(<LogSearch />);
      fireEvent.change(screen.getByLabelText('Start'), { target: { value: '2026-06-01T08:00' } });
      fireEvent.change(screen.getByLabelText('End'), { target: { value: '2026-06-05T08:00' } });
      const filters = await save();
      expect(filters).not.toHaveProperty('lastHours');
      expect(filters.timeRange).toEqual({
        start: new Date('2026-06-01T08:00').toISOString(),
        end: new Date('2026-06-05T08:00').toISOString(),
      });
    });
  });

  it('the next page of a saved search covers the time its first page did', async () => {
    const timeRange = { start: '2026-06-09T12:00:00.000Z', end: '2026-06-10T12:00:00.000Z' };
    serve(response({ results: rows(2), total: 9, totalMode: 'exact', limit: 2, hasMore: true, timeRange }));
    render(<LogSearch />);
    await screen.findByRole('option', { name: 'Service failures' });
    fireEvent.change(screen.getByLabelText('Saved queries'), { target: { value: SAVED_ID } });
    await waitFor(() => expect(searches().at(-1)).toEqual({ savedQueryId: SAVED_ID, offset: 0 }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Load more' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await waitFor(() => expect(searches().at(-1)).toEqual({ savedQueryId: SAVED_ID, offset: 2, timeRange }));
  });

  it.each([
    [1, 'Export the 1 line shown (CSV)'],
    [3, 'Export the 3 lines shown (CSV)'],
  ])('the export button says that it writes %i', async (count, name) => {
    serve(response({ results: rows(count), total: 500, totalMode: 'exact', limit: 100, hasMore: true }));
    render(<LogSearch />);
    expect(await screen.findByRole('button', { name })).toBeEnabled();
  });

  it('leads from the site of a line to its record, and only for who may open it', async () => {
    serve(response({ results: [row('a')], total: 1, totalMode: 'exact', limit: 100 }));
    const { unmount } = render(<LogSearch />);
    expect(await tableScreen.findByRole('link', { name: 'Site One' })).toHaveAttribute('href', '/sites/site-1');
    unmount();
    session.denied = ['sites'];
    render(<LogSearch />);
    expect(await tableScreen.findByText('Site One')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Site One' })).toBeNull();
    session.denied = [];
  });

  it('writes the file in the language of the page; times and the order of the columns stay', async () => {
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
    const createObjectURL = vi.fn((_file: Blob) => 'blob:x');
    Object.assign(URL, { createObjectURL, revokeObjectURL: vi.fn() });
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    try {
      serve(response({ results: [row('a')], total: 1, totalMode: 'exact', limit: 100 }));
      render(<LogSearch />);
      fireEvent.click(await screen.findByRole('button', { name: /CSV/ }));
      const csv = await createObjectURL.mock.calls[0]![0].text();
      const [header, line] = csv.replace(/["\ufeff]/g, '').split(/\r?\n/);
      expect(header).toBe('Zeitstempel,Ebene,Kategorie,Quelle,Ereignis-ID,Nachricht,Gerät,Standort');
      expect(line).toBe('2026-02-08T10:00:00.000Z,Fehler,System,kernel,,Message a,host-1,Site One');
    } finally {
      vi.restoreAllMocks();
      await i18n.changeLanguage('en');
    }
  });
});
