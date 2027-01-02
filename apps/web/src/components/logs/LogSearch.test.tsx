import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import LogSearch from './LogSearch';
import { fetchWithAuth } from '../../stores/auth';
import { tableScreen } from '../shared/history/tableScreen.testUtils';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (select: (s: unknown) => unknown) => select({ tokens: { accessToken: `x.${btoa(JSON.stringify({ scope: 'partner' }))}.x` } }),
}));
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }) }));

const orgState = vi.hoisted(() => ({ currentOrgId: null as string | null, organizations: [] as never[] }));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector: (s: typeof orgState) => unknown) => selector(orgState),
}));

const fetchWithAuthMock = vi.mocked(fetchWithAuth);

function makeResponse(payload: unknown, ok = true): Response {
  return {
    ok,
    json: vi.fn().mockResolvedValue(payload),
  } as unknown as Response;
}

beforeEach(() => window.history.replaceState(null, '', '/logs'));

describe('LogSearch', () => {
  beforeEach(() => {
    orgState.currentOrgId = null;
    fetchWithAuthMock.mockReset();
    fetchWithAuthMock.mockResolvedValue(
      makeResponse({ results: [], total: 0 }),
    );
  });

  // #7158: search/source/start/end datetime inputs each had a sibling
  // <label> that was never linked via htmlFor, so they had no accessible
  // name. Assert the labels now resolve the inputs.
  it('links the search, source, and date range labels to their inputs', async () => {
    render(<LogSearch />);

    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalled());

    expect(screen.getByLabelText('Search')).toBeInTheDocument();
    expect(screen.getByLabelText('Source')).toBeInTheDocument();
    expect(screen.getByLabelText('Start')).toBeInTheDocument();
    expect(screen.getByLabelText('End')).toBeInTheDocument();
  });

  const searchBodies = () => fetchWithAuthMock.mock.calls
    .filter(([url]) => url === '/logs/search').map(([, init]) => JSON.parse(String(init?.body)));

  it('sends typed text once, on Search or Enter, and not while typing', async () => {
    render(<LogSearch />);
    const button = screen.getByRole('button', { name: 'Search Fleet Logs' });
    await waitFor(() => expect(button).toBeEnabled());
    expect(searchBodies()).toHaveLength(1);

    for (const value of ['d', 'di', 'disk']) fireEvent.change(screen.getByLabelText('Search'), { target: { value } });
    await act(async () => { await Promise.resolve(); });
    expect(searchBodies()).toHaveLength(1);
    fireEvent.click(button);
    await waitFor(() => expect(button).toBeEnabled());
    expect(searchBodies()).toHaveLength(2);
    expect(searchBodies()[1]).toMatchObject({ query: 'disk' });

    fireEvent.change(screen.getByLabelText('Source'), { target: { value: 'ntfs' } });
    fireEvent.keyDown(screen.getByLabelText('Source'), { key: 'Enter' });
    await waitFor(() => expect(button).toBeEnabled());
    expect(searchBodies()).toHaveLength(3);
    expect(searchBodies()[2]).toMatchObject({ query: 'disk', source: 'ntfs' });
  });

  it('Load more keeps the text that was searched, not the text typed since', async () => {
    fetchWithAuthMock.mockImplementation(async () => makeResponse({ results: [], total: null, limit: 100, hasMore: true }));
    render(<LogSearch />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Load more' })).toBeEnabled());
    fireEvent.change(screen.getByLabelText('Search'), { target: { value: 'disk' } });
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await waitFor(() => expect(searchBodies()).toHaveLength(2));
    expect(searchBodies()[1]).toMatchObject({ offset: 100 });
    expect(searchBodies()[1]).not.toHaveProperty('query');
  });

  it('asks for the organization chosen in the header, and again when it changes', async () => {
    orgState.currentOrgId = 'org-a';
    const { rerender } = render(<LogSearch />);
    await waitFor(() => expect(searchBodies()).toHaveLength(1));
    expect(searchBodies()[0]).toMatchObject({ orgId: 'org-a' });
    orgState.currentOrgId = 'org-b';
    rerender(<LogSearch />);
    await waitFor(() => expect(searchBodies()).toHaveLength(2));
    expect(searchBodies()[1]).toMatchObject({ orgId: 'org-b', offset: 0 });
    orgState.currentOrgId = null;
    rerender(<LogSearch />);
    await waitFor(() => expect(searchBodies()).toHaveLength(3));
    expect(searchBodies()[2]).not.toHaveProperty('orgId');
  });

  it('every field has the background of the page, so that it can be read in the dark theme', () => {
    render(<LogSearch />);
    const fields = document.querySelectorAll('select, input:not([type="checkbox"])');
    expect(fields.length).toBeGreaterThan(5);
    for (const field of fields) expect(field).toHaveClass('bg-background');
  });

  it('runs saved queries without replacing their filters and pages at the returned limit', async () => {
    const savedQueryId = '75c55207-b3b4-462f-848b-fdd9e849e56d';
    const savedSearches: unknown[] = [];
    fetchWithAuthMock.mockImplementation(async (url, options) => {
      if (url === '/logs/queries') return makeResponse({ data: [{ id: savedQueryId, name: 'Service failures' }] });
      const body = JSON.parse(String(options?.body));
      if (!body.savedQueryId) return makeResponse({ results: [], total: 0 });
      savedSearches.push(body);
      return makeResponse({ results: [], total: null, limit: 17, hasMore: body.offset === 0 });
    });

    render(<LogSearch />);
    await screen.findByRole('option', { name: 'Service failures' });
    fireEvent.change(screen.getByLabelText('Saved queries'), { target: { value: savedQueryId } });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Load more' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await waitFor(() => expect(savedSearches).toEqual([{ savedQueryId, offset: 0 }, { savedQueryId, offset: 17 }]));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull());
    expect(screen.getByRole('button', { name: 'Save Query' })).toBeDisabled();

    fireEvent.change(screen.getByLabelText('Saved queries'), { target: { value: '' } });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save Query' })).toBeEnabled());
    expect(JSON.parse(String(fetchWithAuthMock.mock.lastCall?.[1]?.body))).toMatchObject({ limit: 100, offset: 0 });
  });

  // #12297: a partner user with several orgs has no implicit org, so the API
  // refuses to save unless the body names the org picked in the switcher.
  it.each([
    ['sends the selected organization', 'org-b', { orgId: 'org-b' }],
    ['sends no organization when none is selected', null, {}],
  ])('Save Query %s (#12297)', async (_label, currentOrgId, expectedOrg) => {
    orgState.currentOrgId = currentOrgId;
    render(<LogSearch />);
    const save = screen.getByRole('button', { name: 'Save Query' });
    await waitFor(() => expect(save).toBeEnabled());

    fireEvent.click(save);
    fireEvent.change(await screen.findByLabelText('Name'), { target: { value: 'Service failures' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalledWith('/logs/queries', expect.objectContaining({ method: 'POST' })));
    const post = fetchWithAuthMock.mock.calls.find(([url, options]) => url === '/logs/queries' && options?.method === 'POST')!;
    const body = JSON.parse(String(post[1]?.body));
    expect(body).toMatchObject({ name: 'Service failures', ...expectedOrg });
    if (!currentOrgId) expect(body).not.toHaveProperty('orgId');
  });

  it('keeps custom search available when listing saved queries fails', async () => {
    fetchWithAuthMock.mockImplementation(async (url) => url === '/logs/queries'
      ? makeResponse({}, false)
      : makeResponse({ results: [], total: 0 }));
    render(<LogSearch />);
    expect(await screen.findByText('Could not load saved queries.')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Search Fleet Logs' })).toBeEnabled());
  });

  it.each(['/logs/queries', '/logs/search'])(
    'bounds a stalled %s request without suppressing its timeout error', async (endpoint) => {
      const timeouts: AbortController[] = [];
      const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => {
        const controller = new AbortController();
        timeouts.push(controller);
        return controller.signal;
      });
      let pendingSignal: AbortSignal | undefined;
      fetchWithAuthMock.mockImplementation(async (url, options) => {
        if (url !== endpoint) return makeResponse({ data: [], results: [], total: 0 });
        pendingSignal = options?.signal as AbortSignal;
        return new Promise<Response>((_resolve, reject) => {
          pendingSignal!.addEventListener('abort', () => reject(pendingSignal!.reason), { once: true });
        });
      });
      try {
        render(<LogSearch />);
        await waitFor(() => expect(pendingSignal).toBeDefined());
        expect(timeout).toHaveBeenCalledWith(30_000);
        await act(async () => {
          for (const controller of timeouts) controller.abort(new DOMException('Request timed out', 'TimeoutError'));
        });
        expect(pendingSignal!.aborted).toBe(true);
        expect(await screen.findByText(endpoint === '/logs/queries'
          ? 'Could not load saved queries.' : 'Failed to search logs')).toBeInTheDocument();
        await waitFor(() => expect(screen.getByRole('button', { name: 'Search Fleet Logs' })).toBeEnabled());
      } finally {
        timeout.mockRestore();
      }
    },
  );

  it('ignores a superseded search response after choosing a saved query', async () => {
    const savedQueryId = '75c55207-b3b4-462f-848b-fdd9e849e56d';
    let finishCustom!: (response: Response) => void;
    const pendingCustom = new Promise<Response>((resolve) => { finishCustom = resolve; });
    fetchWithAuthMock.mockImplementation(async (url, options) => {
      if (url === '/logs/queries') return makeResponse({ data: [{ id: savedQueryId, name: 'Service failures' }] });
      return JSON.parse(String(options?.body)).savedQueryId
        ? makeResponse({ results: [], total: 2, limit: 17 })
        : pendingCustom;
    });

    render(<LogSearch />);
    await screen.findByRole('option', { name: 'Service failures' });
    fireEvent.change(screen.getByLabelText('Saved queries'), { target: { value: savedQueryId } });
    await screen.findByText('0 shown of 2 total');
    await act(async () => finishCustom(makeResponse({ results: [], total: 20 })));
    expect(screen.getByText('0 shown of 2 total')).toBeInTheDocument();
  });

  it('ignores the late failure of a superseded search', async () => {
    const savedQueryId = '75c55207-b3b4-462f-848b-fdd9e849e56d';
    let finishCustom!: (response: Response) => void;
    fetchWithAuthMock.mockImplementation(async (url, options) => {
      if (url === '/logs/queries') return makeResponse({ data: [{ id: savedQueryId, name: 'Service failures' }] });
      return JSON.parse(String(options?.body)).savedQueryId
        ? makeResponse({ results: [], total: 2, limit: 17 })
        : new Promise<Response>((resolve) => { finishCustom = resolve; });
    });
    render(<LogSearch />);
    await screen.findByRole('option', { name: 'Service failures' });
    fireEvent.change(screen.getByLabelText('Saved queries'), { target: { value: savedQueryId } });
    await screen.findByText('0 shown of 2 total');
    await act(async () => finishCustom(makeResponse({ error: 'Too late' }, false)));
    expect(screen.getByText('0 shown of 2 total')).toBeInTheDocument();
    expect(screen.queryByTestId('log-search-error')).toBeNull();
  });
});

describe('LogSearch rows select accessible name (#7156)', () => {
  beforeEach(() => {
    fetchWithAuthMock.mockReset();
    fetchWithAuthMock.mockResolvedValue(
      makeResponse({ results: [], total: 0 }),
    );
  });

  it('ties the "Rows" label to the select via htmlFor/id', () => {
    render(<LogSearch />);
    expect(screen.getByRole('combobox', { name: 'Rows' })).toBeInTheDocument();
  });
});

describe('LogSearch result device', () => {
  const row = {
    log: {
      id: 'log-1',
      timestamp: '2026-02-08T10:00:00.000Z',
      level: 'error',
      category: 'system',
      source: 'kernel',
      eventId: null,
      message: 'Disk warning',
      deviceId: 'dev-1',
    },
    device: { id: 'dev-1', hostname: 'host-1', displayName: null, siteId: 'site-1' },
    site: { id: 'site-1', name: 'Site One' },
  };

  beforeEach(() => {
    fetchWithAuthMock.mockReset();
  });

  it('links the device of each result to its record and keeps the site line', async () => {
    fetchWithAuthMock.mockResolvedValue(makeResponse({ results: [row], total: 1 }));
    render(<LogSearch />);

    expect(await tableScreen.findByRole('link', { name: 'host-1' })).toHaveAttribute('href', '/devices/dev-1');
    expect(tableScreen.getByText('Site One')).toBeInTheDocument();
  });

  it('shows the display name when the device has one, as the device list does (#14316)', async () => {
    fetchWithAuthMock.mockResolvedValue(makeResponse({
      results: [{ ...row, device: { ...row.device, displayName: 'Front Desk PC' } }],
      total: 1,
    }));
    render(<LogSearch />);

    expect(await tableScreen.findByRole('link', { name: 'Front Desk PC' })).toHaveAttribute('href', '/devices/dev-1');
    expect(screen.queryByRole('link', { name: 'host-1' })).toBeNull();
    expect(tableScreen.getByText('host-1')).toHaveAttribute('title', 'host-1');
  });

  it('names the link with the device id when the result has no device details', async () => {
    fetchWithAuthMock.mockResolvedValue(makeResponse({ results: [{ ...row, device: null }], total: 1 }));
    render(<LogSearch />);

    expect(await tableScreen.findByRole('link', { name: 'dev-1' })).toHaveAttribute('href', '/devices/dev-1');
  });
});
