import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import NetworkChangesPanel from './NetworkChangesPanel';
import { fetchWithAuth } from '../../stores/auth';
import { showToast } from '../shared/Toast';

vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }) }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('../shared/Toast', async (importOriginal) => ({ ...(await importOriginal<typeof import('../shared/Toast')>()), showToast: vi.fn() }));
vi.mock('./NetworkChangeDetailModal', () => ({ default: () => null }));
// The rows are drawn twice (table and cards); 450 rows need only one of them.
vi.mock('../shared/ResponsiveTable', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../shared/ResponsiveTable')>()),
  ResponsiveTable: ({ table }: { table: React.ReactNode }) => <div data-testid="changes-table">{table}</div>,
}));

const fetchMock = vi.mocked(fetchWithAuth);
// Hundreds of rows are drawn several times over; a loaded machine needs more than the usual five seconds.
vi.setConfig({ testTimeout: 20_000 });
const res = (body: unknown, status = 200) =>
  ({ ok: status < 400, status, json: async () => body }) as unknown as Response;

type Row = { id: string; ipAddress: string; acknowledged: boolean };
const event = (n: number): Row & Record<string, unknown> => ({
  id: `ev-${n}`, orgId: 'org-1', siteId: 'site-1', profileId: 'p1', eventType: 'new_device',
  ipAddress: `10.0.${Math.floor(n / 250)}.${n % 250}`, acknowledged: false,
  detectedAt: '2026-12-01T00:00:00.000Z', createdAt: '2026-12-01T00:00:00.000Z',
});

/** The route as it is: newest first, `limit`/`offset`, and a total of what matches. */
let stored: Row[];
let withTotal: boolean;
let failReads: Array<{ status: number; body?: unknown } | Error>;
let failBulkCall: number | null;
let bulkCalls: string[][];

beforeEach(() => {
  vi.clearAllMocks();
  window.location.hash = '';
  stored = [];
  withTotal = true;
  failReads = [];
  failBulkCall = null;
  bulkCalls = [];
  fetchMock.mockImplementation(async (rawUrl, init) => {
    const url = String(rawUrl);
    if (url.startsWith('/discovery/profiles')) {
      return res({ data: [{ id: 'p1', name: 'HQ sweep', alertSettings: { enabled: true, alertOnNew: true } }] });
    }
    if (url === '/network/changes/bulk-acknowledge') {
      const { eventIds } = JSON.parse(String(init?.body)) as { eventIds: string[] };
      bulkCalls.push(eventIds);
      if (eventIds.length > 200) return res({ error: 'Too many events' }, 400);
      if (bulkCalls.length === failBulkCall) return res({ error: 'Second part refused' }, 500);
      stored = stored.filter((row) => !eventIds.includes(row.id));
      return res({ success: true, acknowledgedCount: eventIds.length });
    }
    if (url.startsWith('/network/changes?')) {
      const failure = failReads.shift();
      if (failure instanceof Error) throw failure;
      if (failure) return res(failure.body ?? {}, failure.status);
      const params = new URLSearchParams(url.split('?')[1]);
      const limit = Number(params.get('limit') ?? 100);
      const offset = Number(params.get('offset') ?? 0);
      return res({
        data: stored.slice(offset, offset + limit),
        ...(withTotal ? { pagination: { limit, offset, total: stored.length } } : {}),
      });
    }
    return res({ data: [] });
  });
});

const events = (count: number, from = 0) => Array.from({ length: count }, (_, i) => event(from + i));
// Plain selectors: role queries over hundreds of rows are slow.
const pageRows = () => screen.getByTestId('changes-table').querySelectorAll('tbody tr').length;
/** What the pager counts: the rows that are loaded, of which a page is drawn. */
const rowCount = () => Number(/of ([\d,]+)/.exec(screen.getByTestId('network-changes-pager-range').textContent!)![1]!.replace(',', ''));
const nextPage = () => act(async () => { fireEvent.click(screen.getByTestId('network-changes-pager-next')); });
/** Ticks every row that is loaded, page by page. */
const selectAll = async () => {
  const pages = Math.ceil(rowCount() / pageRows());
  for (let page = 1; ; page++) {
    fireEvent.click(screen.getByTestId('changes-table').querySelector('thead input')!);
    if (page >= pages) return;
    await nextPage();
  }
};
const acknowledgeSelected = async () => {
  fireEvent.click(screen.getByTestId('network-changes-bulk-action-acknowledge'));
  await act(async () => { fireEvent.click(await screen.findByTestId('changes-acknowledge-confirm')); });
};
const toasts = vi.mocked(showToast);
const reads = () => fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith('/network/changes?'));
const panel = () => render(<NetworkChangesPanel currentOrgId="org-1" siteOptions={[{ id: 'site-1', name: 'HQ' }]} timezone="UTC" />);
const loadMore = async () => { await act(async () => { fireEvent.click(await screen.findByTestId('changes-load-more')); }); };

describe('network changes past the first page', () => {
  it('says how many there are and loads the rest page by page', async () => {
    stored = events(450);
    panel();
    expect(await screen.findByText('200 of 450 events loaded')).toBeInTheDocument();
    await loadMore();
    expect(await screen.findByText('400 of 450 events loaded')).toBeInTheDocument();
    await loadMore();
    expect(await screen.findByText('450 events loaded')).toBeInTheDocument();
    expect(rowCount()).toBe(450);
    expect(screen.queryByTestId('changes-load-more')).toBeNull();
    expect(new URLSearchParams(reads()[1]!.split('?')[1]).get('offset')).toBe('200');
  });

  it('offers nothing more when all of them came', async () => {
    stored = events(200);
    panel();
    expect(await screen.findByText('200 events loaded')).toBeInTheDocument();
    expect(screen.queryByTestId('changes-load-more')).toBeNull();
  });

  it('says it for one event', async () => {
    stored = events(1);
    panel();
    expect(await screen.findByText('1 event loaded')).toBeInTheDocument();
  });

  it('says "more" when the route gives no total', async () => {
    withTotal = false;
    stored = events(201);
    panel();
    expect(await screen.findByText('200 events loaded, there are more')).toBeInTheDocument();
    await loadMore();
    expect(await screen.findByText('201 events loaded')).toBeInTheDocument();
  });

  it('keeps the filters on the next page', async () => {
    stored = events(250);
    panel();
    await screen.findByTestId('changes-load-more');
    await loadMore();
    const params = new URLSearchParams(reads().at(-1)!.split('?')[1]);
    expect(params.get('acknowledged')).toBe('false');
    expect(params.get('orgId')).toBe('org-1');
  });

  it('misses no event when some were acknowledged elsewhere between two pages', async () => {
    stored = events(450);
    panel();
    await screen.findByText('200 of 450 events loaded');
    stored = stored.slice(50);
    await loadMore();
    expect(await screen.findByText('400 events loaded')).toBeInTheDocument();
    expect(rowCount()).toBe(400);
  });

  it('shows no event twice when new ones arrived between two pages', async () => {
    withTotal = false;
    stored = events(250);
    panel();
    await screen.findByTestId('changes-load-more');
    stored = [event(900), ...stored];
    await loadMore();
    await waitFor(() => expect(rowCount()).toBe(250));
  });

  it('keeps the list and offers Retry when the next page fails', async () => {
    stored = events(250);
    panel();
    await screen.findByTestId('changes-load-more');
    failReads = [{ status: 500, body: { error: 'Page two failed' } }];
    await loadMore();
    expect(await screen.findByTestId('changes-load-more-error')).toHaveTextContent('Page two failed');
    expect(rowCount()).toBe(200);
    expect(screen.getByText('200 of 250 events loaded')).toBeInTheDocument();
    await act(async () => { fireEvent.click(screen.getByTestId('changes-load-more-error-retry')); });
    expect(await screen.findByText('250 events loaded')).toBeInTheDocument();
    expect(screen.queryByTestId('changes-load-more-error')).toBeNull();
  });

  it('acknowledges more than 200 selected events, and keeps the loaded length after it', async () => {
    stored = events(700);
    panel();
    await screen.findByTestId('changes-load-more');
    await loadMore();
    await screen.findByText('400 of 700 events loaded');
    await selectAll();
    await acknowledgeSelected();
    await waitFor(() => expect(toasts).toHaveBeenCalledWith({ type: 'success', message: 'Acknowledged 400 event(s).' }));
    expect(bulkCalls.map((ids) => ids.length)).toEqual([200, 200]);
    expect(await screen.findByText('300 events loaded')).toBeInTheDocument();
  });

  it('shows what is left when a later part of an acknowledgement fails', async () => {
    stored = events(400);
    panel();
    await screen.findByTestId('changes-load-more');
    await loadMore();
    await screen.findByText('400 events loaded');
    failBulkCall = 2;
    await selectAll();
    await acknowledgeSelected();
    await waitFor(() => expect(toasts).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'Second part refused' })));
    expect(await screen.findByText('200 events loaded')).toBeInTheDocument();
    expect(toasts).toHaveBeenCalledWith({ type: 'success', message: 'Acknowledged 200 event(s).' });
    // The question stays, about the ones that are left: a second answer sends those alone.
    expect(screen.getByRole('dialog')).toHaveAccessibleName('Acknowledge the ticked events (200)');
    await act(async () => { fireEvent.click(screen.getByTestId('changes-acknowledge-confirm')); });
    expect(new Set([...bulkCalls[0]!, ...bulkCalls[2]!]).size).toBe(400);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });
});

describe('network changes that could not be read', () => {
  it('draws the failure with Retry in place of the count, the bulk bar and the list', async () => {
    stored = events(3);
    failReads = [{ status: 500, body: { error: 'Database is down' } }];
    panel();
    const failure = await screen.findByTestId('changes-load-error');
    expect(failure).toHaveTextContent('Database is down');
    expect(screen.queryByText(/events loaded/)).toBeNull();
    expect(screen.queryByText(/No change events/)).toBeNull();
    expect(screen.queryByTestId('changes-table')).toBeNull();
    expect(screen.queryByTestId('network-changes-bulk')).toBeNull();
    await act(async () => { fireEvent.click(screen.getByTestId('changes-load-error-retry')); });
    expect(await screen.findByText('3 events loaded')).toBeInTheDocument();
    expect(screen.queryByTestId('changes-load-error')).toBeNull();
  });

  it('says in its own words that the read took too long', async () => {
    failReads = [{ status: 504 }];
    panel();
    expect(await screen.findByTestId('changes-load-error')).toHaveTextContent('Failed to load network changes');
    expect(screen.getByTestId('changes-load-error')).toHaveTextContent('Try again in a moment.');
  });

  it('offers Retry for a request that got no answer', async () => {
    failReads = [new TypeError('Failed to fetch')];
    panel();
    expect(await screen.findByTestId('changes-load-error-retry')).toBeInTheDocument();
    expect(screen.queryByText('Failed to fetch')).toBeNull();
  });

  it('says that access was refused, without Retry', async () => {
    failReads = [{ status: 403, body: { error: 'Forbidden' } }];
    panel();
    expect(await screen.findByTestId('changes-load-error')).toHaveTextContent('Access denied');
    expect(screen.queryByTestId('changes-load-error-retry')).toBeNull();
  });

  it('keeps the rows when a refresh of the same list fails', async () => {
    stored = events(2);
    panel();
    await screen.findByText('2 events loaded');
    failReads = [{ status: 500 }];
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Refresh' })); });
    expect(await screen.findByTestId('network-changes-stale')).toBeInTheDocument();
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(rowCount()).toBe(2);
    await act(async () => { fireEvent.click(screen.getByTestId('network-changes-stale-retry')); });
    expect(screen.queryByTestId('network-changes-stale')).toBeNull();
  });

  it('does not leave the rows of the earlier filter under a new one that failed', async () => {
    stored = events(2);
    panel();
    await screen.findByText('2 events loaded');
    failReads = [{ status: 500 }];
    await act(async () => { fireEvent.change(screen.getByLabelText('Site'), { target: { value: 'site-1' } }); });
    expect(await screen.findByTestId('changes-load-error')).toBeInTheDocument();
    expect(screen.queryByTestId('changes-table')).toBeNull();
  });

  it('misses no event when some are gone between two pages of one read', async () => {
    stored = events(450);
    panel();
    await waitFor(() => expect(rowCount()).toBe(200));
    await act(async () => { fireEvent.click(screen.getByTestId('changes-load-more')); });
    await waitFor(() => expect(rowCount()).toBe(400));
    // A refresh reads two pages; ten events of the first are gone before the second.
    const route = fetchMock.getMockImplementation()!;
    let first = true;
    fetchMock.mockImplementation(async (url, init) => {
      const answer = await route(url, init);
      if (first && String(url).startsWith('/network/changes?')) { first = false; stored = stored.slice(10); }
      return answer;
    });
    await act(async () => { fireEvent.click(screen.getByText('Refresh')); });
    const shows = (n: number) => new RegExp(`${event(n).ipAddress}(?!\\d)`).test(screen.getByTestId('changes-table').textContent!);
    await waitFor(() => expect(shows(3)).toBe(false));
    for (let page = 1; page < 4; page++) await nextPage();
    expect(shows(205)).toBe(true);
  });

  it('shows no rows of the organization before while the next one loads', async () => {
    stored = events(3);
    const view = panel();
    await waitFor(() => expect(rowCount()).toBe(3));
    fetchMock.mockImplementation(() => new Promise(() => {}));
    await act(async () => {
      view.rerender(<NetworkChangesPanel currentOrgId="org-2" siteOptions={[{ id: 'site-9', name: 'Depot' }]} timezone="UTC" />);
    });
    expect(screen.queryByText(event(0).ipAddress)).toBeNull();
  });
});
