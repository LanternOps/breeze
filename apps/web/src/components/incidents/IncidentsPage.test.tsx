import { render, screen, waitFor, fireEvent, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const fetchWithAuth = vi.fn();
vi.mock('../../stores/auth', () => ({ registerOrgIdProvider: vi.fn(), fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a) }));
const navigateTo = vi.fn();
vi.mock('@/lib/navigation', () => ({ navigateTo: (...a: unknown[]) => navigateTo(...a) }));
import IncidentsPage from './IncidentsPage';

function feed(rows: unknown[]) {
  return { ok: true, status: 200, json: async () => ({ data: rows, pagination: { page: 1, limit: 25, total: rows.length } }) } as Response;
}

const trackedRow = { kind: 'tracked', source: 'breeze', sourceId: 'i1', title: 'War room', severity: 'p1', edrStatus: null, status: 'analyzing', deviceId: null, detectedAt: '2026-06-20T00:00:00Z', trackedIncidentId: 'inc-123', linkOut: null };
const findingRow = { kind: 'finding', source: 'huntress', sourceId: 'hunt-1', title: 'Huntress: Bad login', severity: 'p2', edrStatus: 'open', status: null, deviceId: 'd1', detectedAt: '2026-06-19T00:00:00Z', trackedIncidentId: null, linkOut: null };
const findingRowWithLink = { ...findingRow, linkOut: 'https://huntress.io/portal/incident/hunt-1' };

beforeEach(() => {
  fetchWithAuth.mockReset();
  navigateTo.mockReset();
  window.history.replaceState(null, '', '/incidents');
});

describe('IncidentsPage kind-filter select accessible name (#7156)', () => {
  it('gives the kind filter select a real accessible name', async () => {
    fetchWithAuth.mockResolvedValueOnce(feed([]));
    render(<IncidentsPage />);
    expect(await screen.findByRole('combobox', { name: 'Kind' })).toBeInTheDocument();
  });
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

  it('labels a Defender detection and links to its threat, not to the EDR page', async () => {
    const sourceId = '11111111-1111-4111-8111-111111111111';
    fetchWithAuth.mockResolvedValueOnce(feed([{ ...findingRow, source: 'windows_defender', sourceId, title: 'Trojan:Win32/Test' }]));
    render(<IncidentsPage />);
    expect(await screen.findByText('Microsoft Defender')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'View threat' })).toHaveAttribute('href', `/security/scans#threats&threat=${sourceId}`);
    expect(screen.queryByText('Promote from the EDR view')).not.toBeInTheDocument();
  });

  it('hits /incidents/feed', async () => {
    fetchWithAuth.mockResolvedValueOnce(feed([]));
    render(<IncidentsPage />);
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalled());
    expect(fetchWithAuth.mock.calls[0][0]).toContain('/incidents/feed');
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

  it('passes kind=finding to the feed endpoint when the kind filter is set to Findings', async () => {
    fetchWithAuth.mockResolvedValue(feed([]));
    render(<IncidentsPage />);
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalled());

    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'finding' } });
    await waitFor(() => {
      const lastUrl = fetchWithAuth.mock.calls[fetchWithAuth.mock.calls.length - 1][0] as string;
      expect(lastUrl).toContain('kind=finding');
    });
  });

  it('passes kind=tracked to the feed endpoint when the kind filter is set to Tracked', async () => {
    fetchWithAuth.mockResolvedValue(feed([]));
    render(<IncidentsPage />);
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalled());

    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'tracked' } });
    await waitFor(() => {
      const lastUrl = fetchWithAuth.mock.calls[fetchWithAuth.mock.calls.length - 1][0] as string;
      expect(lastUrl).toContain('kind=tracked');
    });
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
