import { act, render, screen, waitFor, fireEvent, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const fetchWithAuth = vi.fn();
const auth = vi.hoisted(() => ({ user: { permissions: [] as Array<{ resource: string; action: string }> } }));
vi.mock('../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a),
  useAuthStore: (select: (state: typeof auth) => unknown) => select(auth),
}));
const navigateTo = vi.fn();
vi.mock('@/lib/navigation', () => ({ navigateTo: (...a: unknown[]) => navigateTo(...a) }));
import IncidentsPage from './IncidentsPage';
import { watchMoves } from '../security/moveTestKit';
import { threatsHrefFromOld } from '../security/threats/oldThreatLinks';

function feed(rows: unknown[]) {
  return { ok: true, status: 200, json: async () => ({ data: rows, pagination: { page: 1, limit: 25, total: rows.length } }) } as Response;
}

const trackedRow = { kind: 'tracked', source: 'breeze', sourceId: 'i1', title: 'War room', severity: 'p1', edrStatus: null, status: 'analyzing', deviceId: null, detectedAt: '2026-06-20T00:00:00Z', trackedIncidentId: 'inc-123', linkOut: null };
const findingRow = { kind: 'finding', source: 'huntress', sourceId: 'hunt-1', title: 'Huntress: Bad login', severity: 'p2', edrStatus: 'open', status: null, deviceId: 'd1', detectedAt: '2026-06-19T00:00:00Z', trackedIncidentId: null, linkOut: null };
const findingRowWithLink = { ...findingRow, linkOut: 'https://huntress.io/portal/incident/hunt-1' };

beforeEach(() => {
  fetchWithAuth.mockReset();
  navigateTo.mockReset();
  auth.user.permissions = [{ resource: 'alerts', action: 'read' }, { resource: 'devices', action: 'read' }];
  window.history.replaceState(null, '', '/incidents');
});

describe('IncidentsPage feed', () => {
  it('renders source badges for tracked and finding rows', async () => {
    fetchWithAuth.mockResolvedValueOnce(feed([trackedRow, findingRow]));
    render(<IncidentsPage />);
    await waitFor(() => expect(screen.getByText('War room')).toBeInTheDocument());
    expect(screen.getByText('Huntress')).toBeInTheDocument();
    expect(screen.getByText('Bad login', { exact: false })).toBeInTheDocument();
  });

  it('labels the page heading with the security_incidents Beta badge', async () => {
    fetchWithAuth.mockResolvedValueOnce(feed([trackedRow]));
    render(<IncidentsPage />);
    const heading = await screen.findByRole('heading', { level: 1 });
    expect(within(heading).getByTestId('maturity-badge-security_incidents')).toBeInTheDocument();
  });

  it('the request asks for tracked only, and no filter offers anything else', async () => {
    fetchWithAuth.mockResolvedValue(feed([trackedRow]));
    render(<IncidentsPage />);
    await screen.findByText('War room');
    expect(fetchWithAuth.mock.calls.map(([url]) => url)).toEqual(['/incidents/feed?page=1&limit=25&kind=tracked']);
    expect(screen.queryByRole('combobox')).toBeNull();
  });

  it('the description and the empty text speak of incidents, not of threats or findings', async () => {
    fetchWithAuth.mockResolvedValue(feed([]));
    render(<IncidentsPage />);
    expect(await screen.findByTestId('incidents-none')).toHaveTextContent('No incidents foundNo tracked incidents have been recorded yet.');
    expect(screen.getByText('Tracked incidents across your organizations.')).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/finding|EDR/i);
  });

  it('navigates to the tracked incident detail when a tracked row is clicked', async () => {
    fetchWithAuth.mockResolvedValueOnce(feed([trackedRow]));
    render(<IncidentsPage />);
    await waitFor(() => expect(screen.getByText('War room')).toBeInTheDocument());

    fireEvent.click(screen.getByText('War room'));
    expect(navigateTo).toHaveBeenCalledWith('/incidents/inc-123');
  });

  it('does not navigate when a finding row is clicked', async () => {
    fetchWithAuth.mockResolvedValueOnce(feed([findingRow]));
    render(<IncidentsPage />);
    await waitFor(() => expect(screen.getByText('Bad login', { exact: false })).toBeInTheDocument());

    fireEvent.click(screen.getByText('Bad login', { exact: false }));
    expect(navigateTo).not.toHaveBeenCalled();
  });

  it('renders "View in Huntress" anchor when linkOut is set on a finding row', async () => {
    fetchWithAuth.mockResolvedValueOnce(feed([findingRowWithLink]));
    render(<IncidentsPage />);
    await waitFor(() => expect(screen.getByText('Bad login', { exact: false })).toBeInTheDocument());

    const link = screen.getByRole('link', { name: /View in Huntress/ });
    expect(link).toHaveAttribute('href', 'https://huntress.io/portal/incident/hunt-1');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  });

  it('links the promote hint to the EDR page when linkOut is null on a finding row (#14482)', async () => {
    fetchWithAuth.mockResolvedValueOnce(feed([findingRow]));
    render(<IncidentsPage />);
    await waitFor(() => expect(screen.getByText('Bad login', { exact: false })).toBeInTheDocument());

    const link = screen.getByRole('link', { name: 'Promote from the EDR view' });
    expect(link).toHaveAttribute('href', '/security/edr');
    expect(link).not.toHaveAttribute('target');
    expect(screen.queryByRole('link', { name: /View in/ })).toBeNull();
  });
});

describe('IncidentsPage framework EDR sources (#8166)', () => {
  const fwRow = { ...findingRow, source: 'bitdefender', sourceId: 'bd-1', title: 'Ransomware' };

  it('renders the provider label for a framework source', async () => {
    fetchWithAuth.mockResolvedValueOnce(feed([fwRow]));
    render(<IncidentsPage />);
    await waitFor(() => expect(screen.getByText('Ransomware')).toBeInTheDocument());
    expect(screen.getByText('Bitdefender GravityZone')).toBeInTheDocument();
  });

  it('renders a generic non-empty label for an unknown source', async () => {
    fetchWithAuth.mockResolvedValueOnce(feed([{ ...fwRow, source: 'acme', sourceId: 'a-1', title: 'Odd one' }]));
    render(<IncidentsPage />);
    await waitFor(() => expect(screen.getByText('Odd one')).toBeInTheDocument());
    expect(screen.getByText('EDR provider')).toBeInTheDocument();
  });

  it('never renders "undefined" in the View-in-source link for an unknown source with a linkOut', async () => {
    fetchWithAuth.mockResolvedValueOnce(
      feed([{ ...fwRow, source: 'acme', sourceId: 'a-2', title: 'Linked', linkOut: 'https://example.invalid/x' }]),
    );
    render(<IncidentsPage />);
    await waitFor(() => expect(screen.getByText('Linked')).toBeInTheDocument());
    expect(screen.getByRole('link', { name: /View in EDR provider/ })).toBeInTheDocument();
  });
});

describe('IncidentsPage disconnected-integration label (#12726)', () => {
  it('labels a finding synced from a disconnected integration and keeps it listed', async () => {
    fetchWithAuth.mockResolvedValueOnce(feed([
      trackedRow,
      { ...findingRow, integrationDisconnected: true },
      { ...findingRow, sourceId: 'hunt-2', title: 'Huntress: Live finding', integrationDisconnected: false },
    ]));
    render(<IncidentsPage />);
    await waitFor(() => expect(screen.getByText('Huntress: Bad login')).toBeInTheDocument());
    expect(screen.getByText('Huntress: Live finding')).toBeInTheDocument();
    const badges = screen.getAllByTestId('incident-feed-disconnected-badge');
    expect(badges).toHaveLength(1);
    expect(badges[0]).toHaveTextContent('Disconnected integration');
    expect(badges[0]).toHaveAttribute('title', 'Synced from an integration that is no longer connected');
  });
});

describe('IncidentsPage names the device (F2)', () => {
  const D1 = 'aaaaaaaa-0000-4000-8000-000000000001';
  const D2 = 'bbbbbbbb-0000-4000-8000-000000000002';
  const row = (over: Record<string, unknown>) => ({ ...findingRow, ...over });
  const names = (data: unknown) => ({ ok: true, status: 200, json: async () => ({ data }) }) as Response;
  function route(rows: unknown[], options: () => Response | Promise<Response>) {
    fetchWithAuth.mockImplementation((url: string) =>
      Promise.resolve(url.startsWith('/devices/options') ? options() : feed(rows)));
  }
  const cell = (id: string) => screen.findByTestId(`incident-device-${id}`);

  it('links a finding to its device by name, with one lookup for the whole page', async () => {
    route(
      [row({ sourceId: 'f1', deviceId: D1 }), row({ sourceId: 'f2', deviceId: D2 }), row({ sourceId: 'f3', deviceId: D1 })],
      () => names([
        { id: D1, hostname: 'WS-1', displayName: 'Front desk' },
        { id: D2, hostname: 'WS-2', displayName: null },
      ]),
    );
    render(<IncidentsPage />);
    expect(await screen.findAllByRole('link', { name: 'Front desk (WS-1)' })).toHaveLength(2);
    expect(screen.getAllByRole('link', { name: 'Front desk (WS-1)' })[0]).toHaveAttribute('href', `/devices/${D1}`);
    expect(screen.getByRole('link', { name: 'WS-2' })).toHaveAttribute('href', `/devices/${D2}`);
    const lookups = fetchWithAuth.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith('/devices/options'));
    expect(lookups).toHaveLength(1);
    expect(new URL(lookups[0], 'http://x').searchParams.get('includeIds')).toBe(`${D1},${D2}`);
  });

  it('opens the device, not the incident, from a tracked row, and says it is one of the affected ones', async () => {
    route([{ ...trackedRow, deviceId: D1 }], () => names([{ id: D1, hostname: 'WS-1', displayName: null }]));
    render(<IncidentsPage />);
    const link = await screen.findByRole('link', { name: 'WS-1' });
    expect(await cell('i1')).toHaveTextContent('An affected device');
    fireEvent.click(link);
    expect(navigateTo).toHaveBeenCalledTimes(1);
    expect(navigateTo).toHaveBeenCalledWith(`/devices/${D1}`);
  });

  it('says when a finding has no device', async () => {
    route([row({ sourceId: 'f1', deviceId: null })], () => names([]));
    render(<IncidentsPage />);
    expect(await cell('f1')).toHaveTextContent('Not reported');
    expect(fetchWithAuth.mock.calls.some(([url]) => String(url).startsWith('/devices/options'))).toBe(false);
  });

  it.each([
    ['the answer leaves the device out', () => names([])],
    ['the lookup fails', () => ({ ok: false, status: 500, json: async () => ({}) }) as Response],
  ])('keeps the link and says the name is not available when %s', async (_case, options) => {
    route([row({ sourceId: 'f1', deviceId: D1 })], options);
    render(<IncidentsPage />);
    expect(await screen.findByRole('link', { name: 'Device aaaaaaaa (name not available)' })).toHaveAttribute('href', `/devices/${D1}`);
  });
});

describe('the link to the open threats', () => {
  const link = () => screen.queryByRole('link', { name: 'Open threats' });

  it('opens the list as it starts: what is open or in progress', async () => {
    fetchWithAuth.mockResolvedValue(feed([trackedRow]));
    render(<IncidentsPage />);
    await screen.findByText('War room');
    expect(link()).toHaveAttribute('href', '/security/threats');
  });

  it('is hidden without devices:read', async () => {
    auth.user.permissions = [{ resource: 'alerts', action: 'read' }];
    fetchWithAuth.mockResolvedValue(feed([trackedRow]));
    render(<IncidentsPage />);
    await screen.findByText('War room');
    expect(link()).toBeNull();
  });
});

describe('an old link to the findings', () => {
  const PATH = '/incidents';
  const OLD = '#kind=finding&page=2';
  let moves: ReturnType<typeof watchMoves>;
  beforeEach(() => {
    moves = watchMoves();
    fetchWithAuth.mockResolvedValue(feed([trackedRow]));
  });
  afterEach(() => moves.restore());
  const settled = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });

  it('moves once to the threat list, before anything is read', async () => {
    window.history.replaceState(null, '', PATH + OLD);
    render(<IncidentsPage />);
    await settled();
    expect(moves.replace.mock.calls).toEqual([[threatsHrefFromOld(PATH, OLD)]]);
    expect(window.location.pathname).toBe('/security/threats');
    expect(window.location.hash).toContain('findings.page=2');
    expect(window.location.hash).toContain('findings.size=25');
    expect(fetchWithAuth).not.toHaveBeenCalled();
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('followed on the open page: moves once, and Back is the page before', async () => {
    window.history.pushState({ index: 3, scrollX: 0, scrollY: 0 }, '', PATH);
    const steps = window.history.length;
    render(<IncidentsPage />);
    await screen.findByText('War room');
    act(() => { window.location.hash = OLD; });
    await waitFor(() => expect(moves.replace).toHaveBeenCalled());
    await settled();
    expect(moves.replace.mock.calls).toEqual([[threatsHrefFromOld(PATH, OLD)]]);
    expect(window.history.length).toBe(steps + 1);
    expect(fetchWithAuth.mock.calls.every(([url]) => url === '/incidents/feed?page=1&limit=25&kind=tracked')).toBe(true);

    act(() => window.history.back());
    await waitFor(() => expect(window.location.pathname + window.location.hash).toBe(PATH));
    expect(await screen.findByText('War room')).toBeInTheDocument();
    await settled();
    expect(moves.replace).toHaveBeenCalledTimes(1);
  });

  it('followed on the open page: only the loading state while the browser moves on, and the rows again on Back', async () => {
    // The browser keeps this page on screen until the next one is there.
    moves.replace.mockImplementation(() => {});
    const row = { ...trackedRow, deviceId: '11111111-1111-4111-8111-111111111111' };
    const asked = (path: string) => fetchWithAuth.mock.calls.filter(([url]) => String(url).startsWith(path)).length;
    fetchWithAuth.mockImplementation(async (url: string) => (url.startsWith('/devices/options')
      ? { ok: false, status: 500, json: async () => ({}) }
      : { ok: true, status: 200, json: async () => ({ data: [row], pagination: { page: 1, limit: 25, total: 40 } }) }));
    window.history.pushState(null, '', PATH);
    render(<IncidentsPage />);
    await screen.findByText('War room');
    await settled();
    expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled();
    const before = { feed: asked('/incidents/feed'), names: asked('/devices/options') };
    expect(before).toEqual({ feed: 1, names: 1 });

    act(() => { window.location.hash = OLD; });
    await waitFor(() => expect(moves.replace).toHaveBeenCalled());
    await settled();
    expect(screen.queryByText('War room')).toBeNull();
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Next' })).toBeNull();
    expect(screen.queryByText(/Page 2/)).toBeNull();
    // It is drawn after a moment, as everywhere.
    expect(await screen.findByTestId('incidents-loading')).toBeInTheDocument();
    expect({ feed: asked('/incidents/feed'), names: asked('/devices/options') }).toEqual(before);

    act(() => window.history.back());
    expect(await screen.findByText('War room')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled();
  });

  it('the page that the browser brings back as it was left reads the page of its own address', async () => {
    // The browser leaves the old address in place until the next page is there.
    moves.replace.mockImplementation(() => {});
    window.history.replaceState(null, '', PATH + OLD);
    render(<IncidentsPage />);
    window.history.replaceState(null, '', PATH);
    act(() => { window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true })); });
    await screen.findByText('War room');
    expect(fetchWithAuth.mock.calls.map(([url]) => url)).toEqual(['/incidents/feed?page=1&limit=25&kind=tracked']);
  });

  it('followed while there are no incidents: this page writes no address while the next one loads', async () => {
    fetchWithAuth.mockResolvedValue(feed([]));
    moves.replace.mockImplementation(() => {});
    render(<IncidentsPage />);
    await screen.findByTestId('incidents-none');
    act(() => { window.location.hash = OLD; });
    await waitFor(() => expect(moves.replace).toHaveBeenCalled());
    await settled();
    expect(window.location.pathname + window.location.hash).toBe(PATH + OLD);
  });

  it.each(['#kind=tracked', '#kind=tracked&page=2', '#page=2'])('%s stays on the page', async (hash) => {
    window.history.replaceState(null, '', PATH + hash);
    fetchWithAuth.mockResolvedValue({ ok: true, status: 200, json: async () => ({ data: [trackedRow], pagination: { page: 1, limit: 25, total: 40 } }) });
    render(<IncidentsPage />);
    await screen.findByText('War room');
    await settled();
    expect(moves.replace).not.toHaveBeenCalled();
    expect(window.location.hash).toBe(hash);
    expect(fetchWithAuth.mock.calls[0]![0]).toBe(`/incidents/feed?page=${hash.includes('page') ? 2 : 1}&limit=25&kind=tracked`);
  });
});
