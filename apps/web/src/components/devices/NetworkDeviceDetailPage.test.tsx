import '@/lib/i18n';

import { replaceUrl } from '@/lib/replaceUrl';
import { render, screen, waitFor, fireEvent, cleanup, act, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import NetworkDeviceDetailPage from './NetworkDeviceDetailPage';
import { navigateTo } from '@/lib/navigation';
import { showToast } from '../shared/Toast';
import { topologyGraphFixture, topologySettingsFixture, SITE, NODE } from '../topology/topologyFixtures';

const scrollWithinNearest = vi.hoisted(() => vi.fn<typeof import('@/lib/scrollWithin').scrollWithinNearest>(() => true));
vi.mock('@/lib/authScope', () => ({
  useJwtClaims: () => ({ status: 'resolved', claims: { scope: 'partner', orgId: null, partnerId: null } }),
  getJwtClaims: () => ({ scope: 'partner', orgId: null, partnerId: null }),
}));
vi.mock('@/lib/scrollWithin', () => ({ scrollWithinNearest }));

// Keep legacy discovery/action queues separate from the new parallel reads.
const { fetchWithAuthMock, monitoringFetchMock, placementFetchMock, circuitsFetchMock } = vi.hoisted(() => ({
  fetchWithAuthMock: vi.fn(), monitoringFetchMock: vi.fn(), placementFetchMock: vi.fn(), circuitsFetchMock: vi.fn(),
}));
vi.mock('../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (select: (state: unknown) => unknown) => select({ user: { permissions: [{ resource: '*', action: '*' }] } }),
  // PhysicalPlacementCard's and AssetCircuitCard's GETs are routed away so it doesn't shift the Once queues or call counts.
  fetchWithAuth: (url: string, init?: RequestInit) =>
    url.endsWith('/placement') ? placementFetchMock(url, init)
    : url.endsWith('/circuits') ? circuitsFetchMock(url, init)
    : url.startsWith('/monitoring/assets/') || url.startsWith('/monitors?assetId=') || url === '/snmp/templates'
      ? monitoringFetchMock(url, init) : init === undefined ? fetchWithAuthMock(url) : fetchWithAuthMock(url, init),
}));

vi.mock('@/lib/navigation', () => ({
  navigateTo: vi.fn(),
}));

// runAction surfaces outcome through showToast; mock it so the popover's
// Connect assertions don't depend on the real toast DOM/timers.
vi.mock('../shared/Toast', () => ({
  showToast: vi.fn(),
}));

vi.mock('../topology/TopologyCanvas', () => ({ default: () => <div data-testid="topology-canvas" /> }));

const showToastMock = vi.mocked(showToast);

placementFetchMock.mockImplementation(async () => ({
  ok: true,
  status: 200,
  json: async () => ({
    subject: { kind: 'asset', id: '11111111-1111-1111-1111-111111111111' },
    authority: { kind: 'asset', id: '11111111-1111-1111-1111-111111111111', linked: false },
    placement: null,
  }),
}));

circuitsFetchMock.mockImplementation(async () => ({ ok: false, status: 500, json: async () => ({}) }));

const makeJsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as Response;

const devicesResponse = (devices: Array<{ id: string; displayName?: string; hostname?: string; status: string }>) =>
  makeJsonResponse({ data: devices });

const ASSET_ID = '11111111-1111-1111-1111-111111111111';

const baseReachability = {
  state: 'responding' as const,
  source: 'snmp' as const,
  observedAt: new Date(Date.now() - 2 * 60_000).toISOString(),
  lastKnown: null,
  detail: { snmp: { state: 'ok' as const, observedAt: new Date(Date.now() - 2 * 60_000).toISOString(), consecutiveFailures: 0 } },
};

const baseAsset = {
  reachability: baseReachability,
  id: ASSET_ID,
  orgId: 'org-1',
  siteId: 'site-1',
  assetType: 'switch',
  approvalStatus: 'approved',
  isOnline: true,
  hostname: 'core-switch-01',
  label: 'Main Switch',
  ipAddress: '10.0.0.2',
  macAddress: 'aa:bb:cc:dd:ee:ff',
  manufacturer: 'Cisco',
  model: 'C9300',
  openPorts: [
    { port: 22, service: 'ssh' },
    { port: 443, service: 'https' },
  ],
  osFingerprint: 'IOS-XE',
  snmpData: { sysName: 'core-switch-01', sysDescr: 'Cisco IOS' },
  responseTimeMs: 2.4,
  linkedDeviceId: null,
  linkedDeviceName: null,
  snmpMonitoringEnabled: true,
  networkMonitoringEnabled: false,
  monitoringEnabled: true,
  discoveryMethods: ['arp', 'snmp'],
  profileName: 'HQ LAN',
  notes: 'Closet A',
  tags: ['critical', 'core'],
  firstSeenAt: '2026-05-01T10:00:00.000Z',
  lastSeenAt: '2026-06-26T10:00:00.000Z',
};

const baseCollection = {
  status: 'ok', templateId: 'template-1', pollingInterval: 300,
  lastPolledAt: new Date(Date.now() - 120_000).toISOString(), nextPollAt: null,
  consecutiveFailures: 0, oids: [],
};
function monitoringResponse(url: string): Promise<Response> {
  if (url === `/monitoring/assets/${ASSET_ID}`) return Promise.resolve(makeJsonResponse({ collection: baseCollection, snmpDevice: null }));
  if (url === '/snmp/templates') return Promise.resolve(makeJsonResponse({ data: [{ id: 'template-1', name: 'Switch template' }] }));
  return Promise.resolve(makeJsonResponse({ data: [] }));
}

// OverflowTabs measures button widths via `offsetWidth`, which jsdom always
// reports as 0 against a `clientWidth` of 0 — that collapses to "fits 1 tab"
// (see computeVisible in OverflowTabs.tsx), so with two tabs "Overview" stays
// visible and "Monitoring" always lands in the "More" dropdown in tests.
function openMonitoringTab() {
  fireEvent.click(screen.getByText('More'));
  fireEvent.click(screen.getByTestId('network-detail-tab-monitoring'));
}

describe('NetworkDeviceDetailPage', () => {
  it('shows the persisted SNMP error in the header', async () => {
    fetchWithAuthMock.mockImplementation((url: string) => Promise.resolve(
      makeJsonResponse(url === `/discovery/assets/${ASSET_ID}` ? { data: baseAsset } : { data: [] }),
    ));
    monitoringFetchMock.mockImplementation((url: string) => url === `/monitoring/assets/${ASSET_ID}`
      ? Promise.resolve(makeJsonResponse({ collection: baseCollection, snmpDevice: {
        lastError: 'SNMP walk timed out', lastErrorAt: '2026-09-16T10:00:00.000Z',
      } }))
      : monitoringResponse(url));
    render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
    expect(await screen.findByTestId('network-device-last-error')).toHaveTextContent('Last error: SNMP walk timed out');
  });

  it('omits the last error line when the successful poll cleared the error', async () => {
    fetchWithAuthMock.mockImplementation((url: string) => Promise.resolve(
      makeJsonResponse(url === `/discovery/assets/${ASSET_ID}` ? { data: baseAsset } : { data: [] }),
    ));
    monitoringFetchMock.mockImplementation((url: string) => url === `/monitoring/assets/${ASSET_ID}`
      ? Promise.resolve(makeJsonResponse({ collection: baseCollection, snmpDevice: { lastError: null, lastErrorAt: null } }))
      : monitoringResponse(url));
    render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
    await screen.findByTestId('network-device-name');
    expect(screen.queryByTestId('network-device-last-error')).not.toBeInTheDocument();
  });

  it('composes the reachability card, the type health card and the monitoring sections from the asset and monitoring endpoints', async () => {
    fetchWithAuthMock.mockImplementation((url: string) => Promise.resolve(
      makeJsonResponse(url === `/discovery/assets/${ASSET_ID}` ? { data: baseAsset } : { data: [] }),
    ));
    monitoringFetchMock.mockImplementation((url: string) => url === `/monitoring/assets/${ASSET_ID}`
      ? Promise.resolve(makeJsonResponse({ collection: baseCollection, snmpDevice: { lastError: null, lastErrorAt: null } }))
      : monitoringResponse(url));
    render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
    expect(await screen.findByTestId('network-detail-reachability-card')).toBeInTheDocument();
    expect(screen.getByTestId('network-detail-health')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('network-detail-reach-snmp')).toHaveTextContent('Polling'));
    expect(screen.getByTestId('network-detail-health')).toHaveTextContent('Asset health');
    openMonitoringTab();
    for (const id of ['poll-config', 'oid-table', 'charts', 'checks', 'thresholds']) {
      expect(await screen.findByTestId(`network-detail-${id}`)).toBeInTheDocument();
    }
    expect(monitoringFetchMock).toHaveBeenCalledWith(`/monitors?assetId=${ASSET_ID}`, undefined);
    expect(monitoringFetchMock).toHaveBeenCalledWith(`/monitoring/assets/${ASSET_ID}/thresholds`, undefined);
    expect(monitoringFetchMock).toHaveBeenCalledWith('/snmp/templates', undefined);
  });

  it.each(['approve', 'dismiss'] as const)('reports a failed read after a saved %s', async (action) => {
    let saved = false;
    fetchWithAuthMock.mockImplementation((url: string) => {
      if (url === `/discovery/assets/${ASSET_ID}/${action}`) {
        saved = true;
        return Promise.resolve(makeJsonResponse({ success: true }));
      }
      if (url === `/discovery/assets/${ASSET_ID}`) return Promise.resolve(saved
        ? makeJsonResponse({}, false) : makeJsonResponse({ data: { ...baseAsset, approvalStatus: 'pending' } }));
      return Promise.resolve(devicesResponse([]));
    });
    render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
    fireEvent.click(await screen.findByTestId(`network-detail-${action}`));
    await waitFor(() => expect(showToastMock).toHaveBeenCalledWith({
      type: 'error', message: 'Saved, but the page could not refresh. Reload to see the change.',
    }));
    expect(screen.getByTestId(`network-detail-${action}`)).toBeEnabled();
  });

  it('uses the site Chicago timezone for the badge title and First seen', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse({ data: {
      ...baseAsset, siteTimezone: 'America/Chicago', firstSeenAt: '2026-09-16T10:07:00.000Z',
      reachability: { ...baseReachability, observedAt: '2026-09-16T10:07:00.000Z' },
    } }));
    render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
    expect(await screen.findByTestId('network-device-status')).toHaveAttribute('title', expect.stringContaining('05:07'));
    expect(screen.getByTestId('network-detail-first-seen')).toHaveTextContent('05:07');
  });

  it('polls a pending 202 probe after 3 s and displays timeout after 63 s', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let pending = false;
      fetchWithAuthMock.mockImplementation((url: string) => {
        if (url.endsWith('/probe')) {
          pending = true;
          return Promise.resolve(makeJsonResponse({ probe: { state: 'pending' } }, true, 202));
        }
        // Exercise the compatibility fallback when only reachability.detail.probe is present.
        if (url === `/discovery/assets/${ASSET_ID}`) return Promise.resolve(makeJsonResponse({ data: {
          ...baseAsset, reachability: { ...baseReachability, detail: {
            ...baseReachability.detail, ...(pending ? { probe: { state: 'pending', observedAt: null, responseMs: null } } : {}),
          } },
        } }));
        return Promise.resolve(devicesResponse([]));
      });
      render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
      fireEvent.click(await screen.findByTestId('network-detail-card-check-now'));
      await waitFor(() => expect(screen.getByTestId('network-detail-card-probe-status')).toBeInTheDocument());
      const gets = () => fetchWithAuthMock.mock.calls.filter(([url]) => url === `/discovery/assets/${ASSET_ID}`).length;
      await act(async () => {});
      const before = gets();
      await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
      expect(gets()).toBe(before + 1);
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      expect(screen.getByTestId('network-detail-card-probe-error')).toHaveTextContent("The agent didn't answer within a minute");
      expect(screen.getByTestId('network-detail-card-check-now')).toBeEnabled();
    } finally { vi.useRealTimers(); }
  });

  it('names the probe source in the header after a successful check', async () => {
    let checked = false;
    fetchWithAuthMock.mockImplementation((url: string) => {
      const probe = { state: 'ok', observedAt: new Date().toISOString(), responseMs: 4 };
      if (url.endsWith('/probe')) { checked = true; return Promise.resolve(makeJsonResponse({ probe })); }
      if (url === `/discovery/assets/${ASSET_ID}`) return Promise.resolve(makeJsonResponse({ data: {
        ...baseAsset, ...(checked ? { probe, reachability: {
          ...baseReachability, source: 'probe', observedAt: probe.observedAt, detail: { probe },
        } } : {}),
      } }));
      return Promise.resolve(devicesResponse([]));
    });
    render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
    fireEvent.click(await screen.findByTestId('network-detail-card-check-now'));
    await waitFor(() => expect(screen.getByTestId('network-device-status')).toHaveTextContent(/Responding · probe/i));
    expect(fetchWithAuthMock.mock.calls.filter(([url]) => url.endsWith('/probe'))).toHaveLength(1);
  });

  it.each(['approve', 'dismiss'] as const)('uses the single writer to %s and refreshes the banner', async (action) => {
    const approvalStatus = action === 'approve' ? 'approved' : 'dismissed';
    fetchWithAuthMock
      .mockResolvedValueOnce(makeJsonResponse({ data: { ...baseAsset, approvalStatus: 'pending' } }))
      .mockResolvedValueOnce(devicesResponse([]))
      .mockResolvedValueOnce(makeJsonResponse({ success: true }))
      .mockResolvedValueOnce(makeJsonResponse({ data: { ...baseAsset, approvalStatus } }));
    render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
    fireEvent.click(await screen.findByTestId(`network-detail-${action}`));
    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalledWith(
      `/discovery/assets/${ASSET_ID}/${action}`, { method: 'PATCH' },
    ));
    await waitFor(() => expect(screen.getByTestId('network-detail-live').textContent).toMatch(
      action === 'approve' ? /approved/i : /dismissed/i,
    ));
    expect(screen.queryByTestId('network-detail-dismiss')).toBeNull();
  });

  it.each(['approve', 'dismiss'] as const)('clears busy after a failed %s without duplicate feedback', async (action) => {
    fetchWithAuthMock
      .mockResolvedValueOnce(makeJsonResponse({ data: { ...baseAsset, approvalStatus: 'pending' } }))
      .mockResolvedValueOnce(devicesResponse([]))
      .mockResolvedValueOnce(makeJsonResponse({ error: 'Decision failed' }, false));
    render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
    fireEvent.click(await screen.findByTestId(`network-detail-${action}`));
    await waitFor(() => expect(showToastMock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByTestId('network-detail-approve')).toBeEnabled());
    expect(screen.getByTestId('network-detail-dismiss')).toBeEnabled();
    expect(screen.getByTestId('network-detail-live')).toBeEmptyDOMElement();
  });

  it('renders unknown approval muted without triage actions and missing reachability as unverified', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse({
      data: { ...baseAsset, approvalStatus: 'future-status', reachability: null },
    }));
    render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
    await screen.findByTestId('network-device-detail');
    expect(screen.getByTestId('network-detail-approval-badge')).toHaveClass('bg-muted');
    expect(screen.queryByTestId('network-detail-approval-banner')).toBeNull();
    expect(screen.getByTestId('network-device-status')).toHaveTextContent('Unverified · never observed');
  });

  it('hides the approval badge when approved and shows the banner when pending', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(
      makeJsonResponse({ data: { ...baseAsset, reachability: baseReachability } }),
    );
    render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
    await screen.findByTestId('network-device-detail');
    expect(screen.queryByTestId('network-detail-approval-badge')).toBeNull();
    expect(screen.queryByTestId('network-detail-approval-banner')).toBeNull();

    cleanup();
    fetchWithAuthMock.mockResolvedValueOnce(
      makeJsonResponse({ data: { ...baseAsset, approvalStatus: 'pending', reachability: baseReachability } }),
    );
    render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
    await screen.findByTestId('network-device-detail');
    expect(screen.getByTestId('network-detail-approval-badge')).toBeInTheDocument();
    expect(screen.getByTestId('network-detail-approval-banner')).toBeInTheDocument();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    fetchWithAuthMock.mockReset();
    monitoringFetchMock.mockReset().mockImplementation(monitoringResponse);
    window.location.hash = '';
  });

  afterEach(() => {
    window.location.hash = '';
  });

  it('renders identity, network, SNMP and ports from the discovery asset endpoint', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse({ data: baseAsset }));

    render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);

    await screen.findByTestId('network-device-detail');
    expect(fetchWithAuthMock).toHaveBeenCalledWith(`/discovery/assets/${ASSET_ID}`);

    expect(screen.getByTestId('network-device-name').textContent).toContain('Main Switch');
    expect(screen.getByTestId('network-asset-type').textContent).toContain('Switch');
    const status = screen.getByTestId('network-device-status').textContent ?? '';
    expect(status).toContain('Responding');
    expect(status).toContain('SNMP');
    expect(status).not.toBe('Online');
    expect(screen.getByTestId('network-detail-ping').textContent).toContain('2.4 ms');

    const ports = screen.getByTestId('network-detail-ports');
    expect(ports.textContent).toContain('22');
    expect(ports.textContent).toContain('SSH');
    expect(ports.textContent).toContain('443');
    expect(ports.textContent).toContain('HTTPS');
    expect(ports.querySelector('h3')?.textContent).toContain('Open ports');
    expect(screen.getByTestId('network-detail-ports-count').textContent).toBe('2');

    const snmp = screen.getByTestId('network-detail-snmp');
    expect(snmp.textContent).toContain('System name');
    expect(snmp.textContent).toContain('Description');
    expect(snmp.textContent).toContain('Cisco IOS');
  });

  it('renders sourced non-response and a dash ping when the asset is down', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(
      makeJsonResponse({ data: { ...baseAsset, isOnline: false, reachability: { ...baseReachability, state: 'not_responding' }, responseTimeMs: null } }),
    );

    render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
    await screen.findByTestId('network-device-detail');

    expect(screen.getByTestId('network-device-status').textContent).toContain('Not responding');
    expect(screen.getByTestId('network-detail-ping').textContent).toBe('—');
  });

  it('shows empty-state guidance for an asset with no SNMP data and no open ports', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(
      makeJsonResponse({ data: { ...baseAsset, snmpData: {}, openPorts: [] } }),
    );

    render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
    await screen.findByTestId('network-device-detail');

    expect(screen.getByTestId('network-detail-snmp').textContent).toContain('No SNMP data was collected');
    expect(screen.getByTestId('network-detail-ports').textContent).toContain('No open ports were found on the most recent scan');
  });

  it('health card says "No SNMP health data" (not "Nothing is being monitored") when a network check is active (#9646)', async () => {
    const observedAt = new Date(Date.now() - 60_000).toISOString();
    fetchWithAuthMock.mockResolvedValueOnce(
      makeJsonResponse({
        data: {
          ...baseAsset,
          snmpMonitoringEnabled: false,
          reachability: {
            ...baseReachability,
            source: 'network_check',
            detail: { networkCheck: { state: 'online', observedAt, responseMs: 4, monitorId: 'm1' } },
          },
        },
      }),
    );

    render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
    await screen.findByTestId('network-device-detail');

    const empty = screen.getByTestId('network-detail-health-empty');
    expect(empty).toHaveTextContent('No SNMP health data');
    expect(empty).not.toHaveTextContent('Nothing is being monitored yet');
  });

  it('health card keeps "Nothing is being monitored yet" when no check and no SNMP (#9646)', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(
      makeJsonResponse({ data: { ...baseAsset, snmpMonitoringEnabled: false, reachability: { ...baseReachability, detail: {} } } }),
    );

    render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
    await screen.findByTestId('network-device-detail');

    expect(screen.getByTestId('network-detail-health-empty')).toHaveTextContent('Nothing is being monitored yet');
  });

  // "Nothing is being monitored yet" is a claim: only a read that answered can make it.
  describe('health card before and after the monitoring read', () => {
    const openWith = (monitoring: () => Promise<Response>) => {
      fetchWithAuthMock.mockImplementation((url: string) => Promise.resolve(
        makeJsonResponse(url === `/discovery/assets/${ASSET_ID}` ? { data: baseAsset } : { data: [] }),
      ));
      monitoringFetchMock.mockImplementation((url: string) =>
        url === `/monitoring/assets/${ASSET_ID}` ? monitoring() : monitoringResponse(url));
      render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
      return screen.findByTestId('network-device-name');
    };
    const claims = () => screen.queryByText('Nothing is being monitored yet') ?? screen.queryByTestId('network-detail-setup-monitoring');

    it('claims nothing while the read is running', async () => {
      let answer: (response: Response) => void = () => {};
      await openWith(() => new Promise((resolve) => { answer = resolve; }));
      expect(claims()).toBeNull();
      expect(await screen.findByTestId('network-detail-health-loading')).toBeInTheDocument();
      await act(async () => answer(makeJsonResponse({ collection: baseCollection, snmpDevice: null })));
      expect(screen.queryByTestId('network-detail-health-loading')).toBeNull();
      expect(claims()).toBeNull();
    });

    it('shows a failed read with Retry, and the health after it', async () => {
      let healthy = false;
      await openWith(async () => healthy
        ? makeJsonResponse({ collection: baseCollection, snmpDevice: null })
        : makeJsonResponse({ error: 'Database is down' }, false));
      expect(await screen.findByTestId('network-detail-health-error')).toHaveTextContent('Database is down');
      expect(claims()).toBeNull();
      healthy = true;
      await act(async () => { fireEvent.click(screen.getByTestId('network-detail-health-error-retry')); });
      await waitFor(() => expect(screen.queryByTestId('network-detail-health-error')).toBeNull());
      expect(claims()).toBeNull();
    });

    it('takes an answer without a body for a failed read', async () => {
      await openWith(async () => ({ ok: true, status: 200, json: async () => { throw new Error('no body'); } }) as unknown as Response);
      expect(await screen.findByTestId('network-detail-health-error-retry')).toBeInTheDocument();
      expect(claims()).toBeNull();
    });

    it('says that access was refused, without Retry', async () => {
      await openWith(async () => makeJsonResponse({ error: 'Forbidden' }, false, 403));
      expect(await screen.findByTestId('network-detail-health-error')).toHaveTextContent('Access denied');
      expect(screen.queryByTestId('network-detail-health-error-retry')).toBeNull();
      expect(claims()).toBeNull();
    });
  });

  it('falls back to hostname for the display name when no label is set', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(
      makeJsonResponse({ data: { ...baseAsset, label: null } }),
    );

    render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
    await screen.findByTestId('network-device-detail');

    expect(screen.getByTestId('network-device-name').textContent).toContain('core-switch-01');
  });

  it('treats a 200 with a malformed/empty body as a load failure (no blank shell)', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse({ data: {} }));

    render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);

    await screen.findByTestId('network-device-detail-error');
    expect(screen.queryByTestId('network-device-detail')).toBeNull();
    expect(
      screen.getByText(
        "The server returned an unexpected response for this network asset. Try again, and contact support if it keeps happening.",
      ),
    ).toBeTruthy();
  });

  it('shows a recovery message and a Retry action that re-fetches the asset on a load failure', async () => {
    fetchWithAuthMock
      .mockResolvedValueOnce(makeJsonResponse({}, false, 500))
      .mockResolvedValueOnce(makeJsonResponse({ data: baseAsset }))
      .mockResolvedValueOnce(devicesResponse([])); // proxy bridge device list, fetched once the asset loads

    render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);

    await screen.findByTestId('network-device-detail-error');
    expect(
      screen.getByText("Couldn't load this network asset. Check your connection and try again."),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    await screen.findByTestId('network-device-detail');
    expect(fetchWithAuthMock.mock.calls[1][0]).toBe(`/discovery/assets/${ASSET_ID}`);
  });

  it('does NOT render agent-only sections (scripts, terminal, remote desktop, processes)', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse({ data: baseAsset }));

    render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
    await screen.findByTestId('network-device-detail');

    const text = document.body.textContent ?? '';
    expect(text).not.toMatch(/remote desktop/i);
    expect(text).not.toMatch(/run script/i);
    expect(text).not.toMatch(/terminal/i);
    expect(text).not.toMatch(/processes/i);
  });

  it('switches to the monitoring tab via the URL hash', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse({ data: baseAsset }));

    render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
    await screen.findByTestId('network-device-detail');

    expect(screen.getByTestId('network-detail-overview')).toBeTruthy();
    expect(screen.queryByTestId('network-detail-monitoring')).toBeNull();

    openMonitoringTab();

    await screen.findByTestId('network-detail-monitoring');
    expect(window.location.hash).toBe('#monitoring');
    const monitoring = screen.getByTestId('network-detail-monitoring');
    await screen.findByTestId('network-detail-poll-config');
    expect(monitoring.textContent).not.toContain('Enabled');
    expect(monitoring.textContent).toContain('Polling');
  });

  // #reviewFix10b: each tab must point at its panel via aria-controls, and
  // the panel must be named with aria-label (not aria-labelledby) since the
  // labelling tab element doesn't exist in the DOM while it's in overflow.
  it('links each tab to its panel via aria-controls, naming the panel with aria-labelledby', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse({ data: baseAsset }));

    render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
    await screen.findByTestId('network-device-detail');

    const overviewTab = screen.getByTestId('network-detail-tab-overview');
    const panelOf = (content: HTMLElement) => content.closest<HTMLElement>('[role="tabpanel"]')!;
    const overviewPanel = panelOf(screen.getByTestId('network-detail-overview'));
    expect(overviewTab.getAttribute('aria-controls')).toBe(overviewPanel.id);
    expect(overviewPanel.getAttribute('aria-labelledby')).toBe(overviewTab.id);
    expect(overviewPanel).toHaveAccessibleName('Overview');
    expect(overviewPanel).not.toHaveAttribute('aria-label');

    openMonitoringTab();
    const monitoringPanel = panelOf(await screen.findByTestId('network-detail-monitoring'));
    expect(monitoringPanel.getAttribute('aria-labelledby')).toBe('network-detail-tab-monitoring');
    expect(monitoringPanel).toHaveAccessibleName('Monitoring');
    expect(monitoringPanel).not.toHaveAttribute('aria-label');
  });

  it('initializes the active tab from the URL hash on mount', async () => {
    window.location.hash = '#monitoring';
    fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse({ data: baseAsset }));

    render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
    await screen.findByTestId('network-device-detail');

    expect(screen.getByTestId('network-detail-monitoring')).toBeTruthy();
    expect(screen.queryByTestId('network-detail-overview')).toBeNull();
  });

  it('renders a link to the managed device when the asset is linked, labeled "auto-detected"', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(
      makeJsonResponse({
        data: { ...baseAsset, linkedDeviceId: 'dev-9', linkedDeviceName: 'agent-host', linkSource: 'auto' },
      }),
    );

    render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
    await screen.findByTestId('network-device-detail');

    const link = await screen.findByTestId('network-detail-linked-device');
    expect(link.getAttribute('href')).toBe('/devices/dev-9');
    expect(link.textContent).toContain('agent-host');
    expect(screen.getByTestId('network-detail-link-provenance').textContent).toContain('auto-detected');
  });

  it('offers Link settings for a manually linked asset, labeled "set manually"', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(
      makeJsonResponse({
        data: { ...baseAsset, linkedDeviceId: 'dev-9', linkedDeviceName: 'agent-host', linkSource: 'manual' },
      }),
    );

    render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
    await screen.findByTestId('network-device-detail');

    expect(await screen.findByTestId('network-detail-edit-link')).toBeTruthy();
    expect(screen.getByTestId('network-detail-link-provenance').textContent).toContain('set manually');
  });

  // Both link provenances retain the same settings entry point.
  it('offers Link settings for an auto-linked asset too (#3261)', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(
      makeJsonResponse({
        data: { ...baseAsset, linkedDeviceId: 'dev-9', linkedDeviceName: 'agent-host', linkSource: 'auto' },
      }),
    );

    render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
    await screen.findByTestId('network-device-detail');

    await screen.findByTestId('network-detail-linked-device');
    expect(screen.getByTestId('network-detail-edit-link')).toBeTruthy();
  });

  it('shows the "Auto-linking disabled" line when unlinked and suppressed', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(
      makeJsonResponse({
        data: { ...baseAsset, linkedDeviceId: null, autoLinkSuppressedAt: '2026-08-08T00:00:00.000Z' },
      }),
    );

    render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
    await screen.findByTestId('network-device-detail');

    expect(screen.getByTestId('network-detail-suppressed').textContent).toContain(
      'Auto-linking is off for this asset because someone unlinked it',
    );
  });

  it('shows no suppressed-state line when unlinked and not suppressed', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(
      makeJsonResponse({ data: { ...baseAsset, linkedDeviceId: null, autoLinkSuppressedAt: null } }),
    );

    render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
    await screen.findByTestId('network-device-detail');

    expect(screen.queryByTestId('network-detail-suppressed')).toBeNull();
  });

  it('does not flash the loading skeleton or unmount the page while Unlink reloads the asset', async () => {
    let resolveReload!: (value: Response) => void;
    const reloadPromise = new Promise<Response>((resolve) => {
      resolveReload = resolve;
    });

    fetchWithAuthMock
      .mockResolvedValueOnce(
        makeJsonResponse({
          data: { ...baseAsset, linkedDeviceId: 'dev-9', linkedDeviceName: 'agent-host', linkSource: 'manual' },
        }),
      )
      .mockResolvedValueOnce(devicesResponse([]))
      .mockResolvedValueOnce(makeJsonResponse({ success: true }))
      .mockReturnValueOnce(reloadPromise as unknown as Promise<Response>);

    render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
    await screen.findByTestId('network-device-detail');
    const nameBefore = screen.getByTestId('network-device-name');

    fireEvent.click(screen.getByTestId('network-detail-edit-link'));
    fireEvent.click(await screen.findByTestId('network-settings-link-unlink'));
    fireEvent.click(await screen.findByTestId('network-settings-link-unlink-confirm'));

    await waitFor(() =>
      expect(fetchWithAuthMock).toHaveBeenCalledWith(`/discovery/assets/${ASSET_ID}/link`, { method: 'DELETE' }),
    );

    // The reload after DELETE is still in flight — must not show the
    // skeleton or unmount/remount the page.
    expect(screen.queryByTestId('network-device-detail-loading')).toBeNull();
    expect(screen.getByTestId('network-device-name')).toBe(nameBefore);

    resolveReload(makeJsonResponse({ data: { ...baseAsset, linkedDeviceId: null, linkSource: null } }));
    await waitFor(() => expect(screen.queryByTestId('network-settings-link-unlink')).toBeNull());
    expect(screen.queryByTestId('network-device-detail-loading')).toBeNull();
  });

  it('says that the asset is gone for a 404 response, with the way to the list', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse({}, false, 404));

    render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);

    expect(await screen.findByText('This network asset was not found')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Back to Devices & Assets' })).toHaveAttribute('href', '/devices#class=network');
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('does not flash the loading skeleton or unmount the page while Save reloads the asset', async () => {
    let resolveReload!: (value: Response) => void;
    const reloadPromise = new Promise<Response>((resolve) => {
      resolveReload = resolve;
    });

    fetchWithAuthMock
      .mockResolvedValueOnce(makeJsonResponse({ data: { ...baseAsset, assetType: 'workstation' } }))
      .mockResolvedValueOnce(devicesResponse([]))
      .mockResolvedValueOnce(makeJsonResponse({ data: { ...baseAsset, assetType: 'router', typeSource: 'manual' } }))
      .mockReturnValueOnce(reloadPromise as unknown as Promise<Response>);

    render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
    await screen.findByTestId('network-device-detail');
    const nameBefore = screen.getByTestId('network-device-name');

    fireEvent.click(screen.getByTestId('network-detail-edit-identity'));
    fireEvent.change(screen.getByTestId('network-settings-identity-type'), { target: { value: 'router' } });
    fireEvent.click(screen.getByTestId('network-settings-identity-save'));

    await waitFor(() =>
      expect(fetchWithAuthMock.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === 'PATCH')).toBe(true),
    );

    // The post-Save reload is still in flight here — must not show the
    // skeleton or unmount/remount the page.
    expect(screen.queryByTestId('network-device-detail-loading')).toBeNull();
    expect(screen.getByTestId('network-device-name')).toBe(nameBefore);

    resolveReload(makeJsonResponse({ data: { ...baseAsset, assetType: 'router', typeSource: 'manual' } }));

    await waitFor(() => expect(screen.getByTestId('network-settings-identity-save')).toBeDisabled());
    expect(screen.queryByTestId('network-device-detail-loading')).toBeNull();
  });


  it('opens the settings modal from the header button and writes the hash', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse({ data: baseAsset }));
    render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
    await screen.findByTestId('network-device-detail');

    fireEvent.click(screen.getByTestId('network-detail-settings'));

    expect(await screen.findByTestId('network-asset-settings-modal')).toBeInTheDocument();
    expect(window.location.hash).toBe('#overview/settings/identity');
  });

  it.each([
    ['#overview/settings/identity', 'danger', '#overview/settings/danger', 'overview'],
    ['#monitoring/settings/link', 'identity', '#monitoring/settings/identity', 'monitoring'],
  ])('clicking a rail section rewrites the hash and keeps the tab (%s)', async (initialHash, section, expectedHash, tab) => {
    window.location.hash = initialHash;
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ data: baseAsset }));
    render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
    await screen.findByTestId('network-asset-settings-modal');

    fireEvent.click(screen.getByTestId(`network-settings-nav-${section}`));

    await waitFor(() => expect(window.location.hash).toBe(expectedHash));
    expect(screen.getByTestId(`network-settings-panel-${section}`)).toBeInTheDocument();
    expect(screen.getByTestId(`network-detail-${tab}`)).toBeInTheDocument();
  });

  it('opens straight to a section from a deep link', async () => {
    window.location.hash = '#overview/settings/monitoring';
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ data: baseAsset }));
    render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);

    expect(await screen.findByTestId('network-settings-panel-monitoring')).toBeInTheDocument();
  });

  // F2: what was saved in the dialog is what the page behind it shows.
  it.each(['overview', 'monitoring'])('reads the monitoring again after a change in the settings dialog (%s)', async (tab) => {
    window.location.hash = `#${tab}/settings/monitoring`;
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ data: baseAsset }));
    let active = true;
    const snmpDevice = () => ({
      id: 'snmp-1', templateId: 'template-1', pollingInterval: 300, port: 161, snmpVersion: 'v2c',
      isActive: active, lastPolled: null, lastStatus: null,
    });
    const ports = () => ({
      baseOid: '1.3.6.1.2.1.2.2.1.8', name: 'ifOperStatus', mode: 'walk', cadence: 'fast', error: null,
      state: active ? 'collecting' : 'stale', observedAt: baseCollection.lastPolledAt,
      instances: ['1', active ? '1' : '2'].map((value, i) => ({ oid: `1.${i}`, instance: String(i), value, valueType: 'integer', observedAt: baseCollection.lastPolledAt })),
    });
    monitoringFetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (init?.method === 'PATCH') { active = false; return Promise.resolve(makeJsonResponse({ success: true })); }
      if (url === `/monitoring/assets/${ASSET_ID}`) {
        return Promise.resolve(makeJsonResponse({ collection: { ...baseCollection, oids: [ports()] }, snmpDevice: snmpDevice() }));
      }
      return monitoringResponse(url);
    });
    const row = tab === 'overview' ? 'network-detail-health-row-1.3.6.1.2.1.2.2.1.8' : 'network-detail-oid-row-1.3.6.1.2.1.2.2.1.8';
    try {
      render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
      await waitFor(() => expect(screen.getByTestId('network-detail-stat-type')).toHaveTextContent('2 / 2'));
      expect(await screen.findByTestId(row)).toHaveTextContent('Collecting');

      fireEvent.click(await screen.findByTestId('network-settings-snmp-pause'));

      await waitFor(() => expect(screen.getByTestId('network-detail-stat-type')).toHaveTextContent('1 / 2'));
      await waitFor(() => expect(screen.getByTestId(row)).toHaveTextContent('Stale'));
    } finally {
      monitoringFetchMock.mockImplementation(monitoringResponse);
    }
  });

  it.each([
    ['a save that changes monitoring', 'monitoring', 1],
    ['a save that does not', 'identity', 0],
  ])('reads the monitoring again after %s (%s): %i time', async (_name, section, times) => {
    window.location.hash = `#monitoring/settings/${section}`;
    fetchWithAuthMock.mockImplementation((url: string) => Promise.resolve(
      makeJsonResponse(url === `/discovery/assets/${ASSET_ID}` ? { data: baseAsset } : { data: [] })));
    monitoringFetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (init?.method) return Promise.resolve(makeJsonResponse({ success: true }));
      return url === `/monitoring/assets/${ASSET_ID}`
        ? Promise.resolve(makeJsonResponse({ collection: baseCollection, snmpDevice: {
          id: 'snmp-1', templateId: 'template-1', pollingInterval: 300, port: 161, snmpVersion: 'v2c', isActive: true, lastPolled: null, lastStatus: null } }))
        : monitoringResponse(url);
    });
    // Only the page reads the thresholds; the dialog reads its own form.
    const reads = () => monitoringFetchMock.mock.calls.filter(([url]) => url === `/monitoring/assets/${ASSET_ID}/thresholds`).length;
    try {
      render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
      await screen.findByTestId('network-detail-oids');
      const save = section === 'monitoring' ? await screen.findByTestId('network-settings-snmp-pause') : null;
      const before = reads();
      if (save) fireEvent.click(save);
      else {
        fireEvent.change(screen.getByTestId('network-settings-identity-type'), { target: { value: 'router' } });
        fireEvent.click(screen.getByTestId('network-settings-identity-save'));
      }
      const assetReads = () => fetchWithAuthMock.mock.calls.filter(([url, init]) => url === `/discovery/assets/${ASSET_ID}` && !(init as RequestInit | undefined)?.method).length;
      await waitFor(() => expect(assetReads()).toBeGreaterThan(1));
      await screen.findByTestId('network-detail-oids');
      expect(reads() - before).toBe(times);
    } finally {
      monitoringFetchMock.mockImplementation(monitoringResponse);
    }
  });

  it('closing the modal rewrites the hash back to the bare tab', async () => {
    window.location.hash = '#monitoring/settings/link';
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ data: baseAsset }));
    render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
    await screen.findByTestId('network-asset-settings-modal');

    fireEvent.keyDown(screen.getByTestId('network-asset-settings-modal'), { key: 'Escape' });

    await waitFor(() => expect(window.location.hash).toBe('#monitoring'));
    expect(screen.queryByTestId('network-asset-settings-modal')).not.toBeInTheDocument();
  });

  it('a browser back to a tab-only hash closes the modal', async () => {
    window.location.hash = '#overview/settings/danger';
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ data: baseAsset }));
    render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
    await screen.findByTestId('network-asset-settings-modal');

    window.location.hash = '#overview';
    fireEvent(window, new HashChangeEvent('hashchange'));

    await waitFor(() => expect(screen.queryByTestId('network-asset-settings-modal')).not.toBeInTheDocument());
  });

  it('no longer edits the type inline and no longer links out to Discovery', async () => {
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ data: baseAsset }));
    render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
    await screen.findByTestId('network-device-detail');

    expect(screen.queryByTestId('network-asset-type-select')).not.toBeInTheDocument();
    expect(screen.queryByTestId('network-detail-manage-discovery')).not.toBeInTheDocument();
    expect(screen.getByTestId('network-detail-edit-identity')).toBeInTheDocument();
  });

  describe('the choice of the history charts in the address', () => {
    const CHART = '&chart.range=7d&chart.oids=1.3.6.1';

    it('stays while the settings open and close, and while another tab is open', async () => {
      window.location.hash = `#monitoring${CHART}`;
      fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ data: { ...baseAsset, siteId: 'site-7' } }));
      render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
      await screen.findByTestId('network-device-detail');

      fireEvent.click(screen.getByTestId('network-detail-settings'));
      expect(window.location.hash).toBe(`#monitoring/settings/identity${CHART}`);
      fireEvent.click(screen.getAllByTestId('network-detail-tab-overview')[0]!);
      expect(window.location.hash).toBe(`#overview${CHART}`);
      // The map reads its own address form, which has no room for the choice.
      fireEvent.click(screen.getByTestId('network-detail-tab-more'));
      fireEvent.click(await screen.findByTestId('network-detail-tab-topology'));
      expect(window.location.hash).toMatch(/^#topology/);
      expect(window.location.hash).not.toContain('chart.');
      if (!screen.queryByTestId('network-detail-tab-monitoring')) fireEvent.click(screen.getByTestId('network-detail-tab-more'));
      fireEvent.click(await screen.findByTestId('network-detail-tab-monitoring'));
      expect(window.location.hash).toBe(`#monitoring${CHART}`);
    });

    it('goes on with the latest choice after Back and Forward passed the map', async () => {
      window.location.hash = '#monitoring&chart.range=7d';
      fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ data: { ...baseAsset, siteId: 'site-7' } }));
      render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
      await screen.findByTestId('network-device-detail');
      fireEvent.click(screen.getAllByTestId('network-detail-tab-overview')[0]!);
      // The charts write their choice without a new entry; Forward then opens the map.
      act(() => replaceUrl(`${window.location.pathname}#monitoring&chart.range=30d`));
      act(() => {
        window.history.pushState(null, '', '#topology');
        window.dispatchEvent(new HashChangeEvent('hashchange'));
      });
      fireEvent.click(await screen.findByTestId('network-detail-tab-overview'));
      expect(window.location.hash).toBe('#overview&chart.range=30d');
    });
  });

  it('goes on with the choice that Back brought, also when only the browser changed the address', async () => {
    window.location.hash = '#monitoring&chart.range=7d';
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ data: { ...baseAsset, siteId: 'site-7' } }));
    render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
    await screen.findByTestId('network-device-detail');
    const browserGoesTo = (hash: string) => act(() => {
      window.history.pushState(null, '', hash);
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    browserGoesTo('#monitoring&chart.range=30d');
    browserGoesTo('#topology');
    fireEvent.click(await screen.findByTestId('network-detail-tab-overview'));
    expect(window.location.hash).toBe('#overview&chart.range=30d');
  });

  it('says in the panel of the header and in that of a port that the site has more agents', async () => {
    fetchWithAuthMock.mockImplementation(async (url: string) => makeJsonResponse(url.startsWith('/devices?')
      ? { data: [{ id: 'd1', displayName: 'Beta', status: 'online' }], pagination: { nextCursor: 'c', limit: 1, total: 612 } }
      : { data: { ...baseAsset, openPorts: [{ port: 443, service: 'https', http: { status: 200 } }] } }));
    render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
    const note = '1 of 612 online agents are listed. Type a name to find another.';
    fireEvent.click(await screen.findByTestId('network-detail-open-web-ui'));
    expect(await screen.findByText(note)).toBeInTheDocument();
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByText(note)).toBeNull());
    fireEvent.click(screen.getByTestId('network-detail-port-proxy-443'));
    expect(await screen.findByText(note)).toBeInTheDocument();
  });

  describe('site name in the header', () => {
    const header = () => within(screen.getByTestId('network-device-detail-header'));

    it('links the site name to the record of the site', async () => {
      fetchWithAuthMock.mockResolvedValueOnce(
        makeJsonResponse({ data: { ...baseAsset, siteId: 'site-7', siteName: 'HQ Office' } }),
      );
      render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
      await screen.findByTestId('network-device-detail');
      expect(header().getByRole('link', { name: 'HQ Office' })).toHaveAttribute('href', '/sites/site-7');
    });

    it('omits the site when the asset endpoint returns no site name', async () => {
      fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse({ data: { ...baseAsset, siteId: 'site-7', siteName: null } }));

      render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
      await screen.findByTestId('network-device-detail');

      expect(header().queryByRole('link', { name: /site|HQ/i })).toBeNull();
    });
  });

  describe('proxy connect popover', () => {
    it('renders a labeled "Open Web UI" button only for web-ish ports, and it opens that port\'s popover', async () => {
      fetchWithAuthMock
        .mockResolvedValueOnce(makeJsonResponse({ data: baseAsset }))
        .mockResolvedValueOnce(devicesResponse([]));

      render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
      await screen.findByTestId('network-device-detail');

      // baseAsset.openPorts = [{port: 22, service: 'ssh'}, {port: 443, service: 'https'}]
      const trigger = screen.getByTestId('network-detail-port-proxy-443');
      expect(trigger).toBeTruthy();
      expect(trigger.textContent).toContain('Open Web UI');
      expect(screen.queryByTestId('network-detail-port-proxy-22')).toBeNull();

      fireEvent.click(trigger);
      expect(screen.getByTestId('network-detail-proxy-popover-443')).toBeTruthy();
    });

    it('gives the protocol select an accessible label', async () => {
      fetchWithAuthMock
        .mockResolvedValueOnce(makeJsonResponse({ data: baseAsset }))
        .mockResolvedValueOnce(devicesResponse([{ id: 'dev-1', displayName: 'Alpha', status: 'online' }]));

      render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
      await screen.findByTestId('network-device-detail');

      fireEvent.click(screen.getByTestId('network-detail-port-proxy-443'));

      const select = await screen.findByLabelText('Protocol');
      expect(select).toBe(screen.getByTestId('proxy-popover-scheme-select'));
    });

    it("fetches the bridge device list scoped to the asset's site, or unscoped when the asset has no site", async () => {
      fetchWithAuthMock
        .mockResolvedValueOnce(makeJsonResponse({ data: { ...baseAsset, siteId: 'site-1' } }))
        .mockResolvedValueOnce(devicesResponse([]));

      const { unmount } = render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
      await screen.findByTestId('network-device-detail');
      await waitFor(() =>
        expect(fetchWithAuthMock).toHaveBeenCalledWith('/devices?siteId=site-1&status=online&includeTotal=true'),
      );

      unmount();
      vi.clearAllMocks();

      fetchWithAuthMock
        .mockResolvedValueOnce(makeJsonResponse({ data: { ...baseAsset, siteId: null } }))
        .mockResolvedValueOnce(devicesResponse([]));

      render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
      await screen.findByTestId('network-device-detail');
      await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalledWith('/devices?status=online&includeTotal=true'));
    });

    it('prepends the suggested bridge device with a fetch-by-id when the site-scoped list omits it', async () => {
      fetchWithAuthMock
        .mockResolvedValueOnce(
          makeJsonResponse({ data: { ...baseAsset, siteId: 'site-1', suggestedBridgeDeviceId: 'dev-99' } }),
        )
        .mockResolvedValueOnce(
          devicesResponse([{ id: 'dev-1', displayName: 'Alpha', status: 'online' }]),
        )
        .mockResolvedValueOnce(
          makeJsonResponse({ id: 'dev-99', displayName: 'Bridge99', status: 'online' }),
        );

      render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
      await screen.findByTestId('network-device-detail');

      await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalledWith('/devices/dev-99'));

      fireEvent.click(screen.getByTestId('network-detail-port-proxy-443'));
      const select = (await screen.findByTestId('proxy-popover-bridge-select')) as HTMLSelectElement;
      await waitFor(() => expect(select.value).toBe('dev-99'));
      expect(select.textContent).toContain('Bridge99');
    });

    it('shows a pick-agent hint only with several online candidates and no suggested device', async () => {
      fetchWithAuthMock
        .mockResolvedValueOnce(makeJsonResponse({ data: { ...baseAsset, suggestedBridgeDeviceId: null } }))
        .mockResolvedValueOnce(
          devicesResponse([
            { id: 'dev-a', displayName: 'Alpha', status: 'online' },
            { id: 'dev-b', displayName: 'Beta', status: 'online' },
          ]),
        );

      const { unmount } = render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
      await screen.findByTestId('network-device-detail');
      fireEvent.click(screen.getByTestId('network-detail-port-proxy-443'));
      await screen.findByTestId('proxy-popover-bridge-select');
      expect(screen.getByTestId('proxy-popover-bridge-hint')).toBeTruthy();

      unmount();
      vi.clearAllMocks();

      fetchWithAuthMock
        .mockResolvedValueOnce(makeJsonResponse({ data: { ...baseAsset, suggestedBridgeDeviceId: null } }))
        .mockResolvedValueOnce(
          devicesResponse([{ id: 'dev-a', displayName: 'Alpha', status: 'online' }]),
        );

      render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
      await screen.findByTestId('network-device-detail');
      fireEvent.click(screen.getByTestId('network-detail-port-proxy-443'));
      await screen.findByTestId('proxy-popover-bridge-select');
      expect(screen.queryByTestId('proxy-popover-bridge-hint')).toBeNull();
    });

    it('shows a retry-able failure message when the bridge device list fails to load', async () => {
      fetchWithAuthMock
        .mockResolvedValueOnce(makeJsonResponse({ data: baseAsset }))
        .mockResolvedValueOnce(makeJsonResponse({}, false, 500))
        .mockResolvedValueOnce(
          devicesResponse([{ id: 'dev-1', displayName: 'Alpha', status: 'online' }]),
        );

      render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
      await screen.findByTestId('network-device-detail');

      fireEvent.click(screen.getByTestId('network-detail-port-proxy-443'));
      expect(await screen.findByText("Couldn't load the agent list. Retry.")).toBeTruthy();

      fireEvent.click(screen.getByTestId('proxy-popover-retry-agents'));

      const select = (await screen.findByTestId('proxy-popover-bridge-select')) as HTMLSelectElement;
      await waitFor(() => expect(select.value).toBe('dev-1'));
    });

    it('defaults the bridge device to suggestedBridgeDeviceId — never linkedDeviceId — when both are online', async () => {
      fetchWithAuthMock
        .mockResolvedValueOnce(
          makeJsonResponse({
            data: {
              ...baseAsset,
              linkedDeviceId: 'dev-9',
              linkedDeviceName: 'agent-host',
              suggestedBridgeDeviceId: 'dev-42',
            },
          }),
        )
        .mockResolvedValueOnce(
          devicesResponse([
            { id: 'dev-9', displayName: 'Linked Agent', status: 'online' },
            { id: 'dev-42', displayName: 'Discovering Agent', status: 'online' },
          ]),
        );

      render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
      await screen.findByTestId('network-device-detail');

      fireEvent.click(screen.getByTestId('network-detail-port-proxy-443'));

      const select = (await screen.findByTestId('proxy-popover-bridge-select')) as HTMLSelectElement;
      await waitFor(() => expect(select.value).toBe('dev-42'));
      // The regression this default fixes: the old modal defaulted to the
      // identity-linked device, which is a loopback (proxying to the asset
      // through the device it IS). It must never win when the two differ.
      expect(select.value).not.toBe('dev-9');
    });

    it('falls back to the first online device when suggestedBridgeDeviceId is absent', async () => {
      fetchWithAuthMock
        .mockResolvedValueOnce(makeJsonResponse({ data: { ...baseAsset, suggestedBridgeDeviceId: null } }))
        .mockResolvedValueOnce(
          devicesResponse([
            { id: 'dev-offline', displayName: 'Offline Agent', status: 'offline' },
            { id: 'dev-online', displayName: 'Online Agent', status: 'online' },
          ]),
        );

      render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
      await screen.findByTestId('network-device-detail');

      fireEvent.click(screen.getByTestId('network-detail-port-proxy-443'));

      const select = (await screen.findByTestId('proxy-popover-bridge-select')) as HTMLSelectElement;
      await waitFor(() => expect(select.value).toBe('dev-online'));
    });

    it('Connect POSTs /tunnels/proxy-connect with the selected device and opens the proxy tab with the asset param', async () => {
      const openSpy = vi.spyOn(window, 'open').mockImplementation(() => ({}) as Window);

      fetchWithAuthMock
        .mockResolvedValueOnce(
          makeJsonResponse({
            data: { ...baseAsset, linkedDeviceId: 'dev-9', suggestedBridgeDeviceId: 'dev-42' },
          }),
        )
        .mockResolvedValueOnce(
          devicesResponse([
            { id: 'dev-9', displayName: 'Linked Agent', status: 'online' },
            { id: 'dev-42', displayName: 'Discovering Agent', status: 'online' },
          ]),
        )
        .mockResolvedValueOnce(makeJsonResponse({ tunnel: { id: 'tunnel-1' } }, true, 201));

      render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
      await screen.findByTestId('network-device-detail');

      fireEvent.click(screen.getByTestId('network-detail-port-proxy-443'));
      const select = (await screen.findByTestId('proxy-popover-bridge-select')) as HTMLSelectElement;
      await waitFor(() => expect(select.value).toBe('dev-42'));

      fireEvent.click(screen.getByTestId('proxy-popover-connect'));

      await waitFor(() =>
        expect(fetchWithAuthMock).toHaveBeenCalledWith(
          '/tunnels/proxy-connect',
          expect.objectContaining({ method: 'POST' }),
        ),
      );

      const call = fetchWithAuthMock.mock.calls.find(([url]) => url === '/tunnels/proxy-connect');
      const body = JSON.parse((call![1] as RequestInit).body as string);
      expect(body).toEqual({
        deviceId: 'dev-42',
        discoveredAssetId: ASSET_ID,
        port: 443,
        scheme: 'https',
        skipTlsVerify: false,
      });

      await waitFor(() => expect(openSpy).toHaveBeenCalledTimes(1));
      const [url] = openSpy.mock.calls[0] as [string, string?];
      expect(url).toContain('/remote/proxy/tunnel-1');
      expect(url).toContain(`asset=${ASSET_ID}`);
      expect(url).toContain(`target=${encodeURIComponent('10.0.0.2:443')}`);

      openSpy.mockRestore();
    });

    it.each([
      ['none was found', [{ port: 443, service: 'https', web: null }], 'No web page was found on this asset'],
      ['no port is open', [], 'No web page was found on this asset'],
      ['the ports were not scanned', null, 'This asset was not checked for web pages yet'],
    ])('says in the header when %s, and offers only another port', async (_why, openPorts, message) => {
      fetchWithAuthMock
        .mockResolvedValueOnce(makeJsonResponse({ data: { ...baseAsset, openPorts } }))
        .mockResolvedValueOnce(devicesResponse([{ id: 'dev-42', displayName: 'Agent', status: 'online' }]));

      render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
      await screen.findByTestId('network-device-detail');

      expect(screen.getByTestId('network-detail-no-web-page')).toHaveTextContent(message);
      expect(screen.queryByRole('button', { name: 'Open Web UI' })).toBeNull();
      fireEvent.click(screen.getByTestId('network-detail-other-port'));
      expect(((await screen.findByTestId('proxy-popover-port')) as HTMLInputElement).value).toBe('');
    });

    it('offers the pages that the scan confirmed, in the header and on their ports', async () => {
      const web = (scheme: string, tls?: string) => ({ scheme, tls, checkedAt: '2026-12-28T10:00:00Z' });
      fetchWithAuthMock
        .mockResolvedValueOnce(makeJsonResponse({ data: { ...baseAsset, openPorts: [
          { port: 80, service: 'http', web: null },
          { port: 443, service: 'https', web: web('https', 'untrusted') },
          { port: 631, service: 'ipp', web: web('http') },
        ] } }))
        .mockResolvedValueOnce(devicesResponse([{ id: 'dev-42', displayName: 'Agent', status: 'online' }]));

      render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
      await screen.findByTestId('network-device-detail');

      expect(screen.queryByTestId('network-detail-no-web-page')).toBeNull();
      expect(screen.queryByTestId('network-detail-port-proxy-80')).toBeNull();
      expect(screen.getByTestId('network-detail-port-proxy-443')).toBeTruthy();
      expect(screen.getByTestId('network-detail-port-proxy-631')).toBeTruthy();
      fireEvent.click(screen.getByTestId('network-detail-open-web-ui'));
      const select = await screen.findByTestId('proxy-popover-page-select');
      expect(Array.from(select.querySelectorAll('option')).map((o) => o.textContent)).toEqual(['443 · HTTPS', '631 · HTTP']);
      // The last scan is months old, but SNMP answered two minutes ago.
      await screen.findByTestId('proxy-popover-connect');
      expect(screen.queryByTestId('proxy-popover-last-seen')).toBeNull();
    });

    it('says at Connect when the device was last seen, on every way in', async () => {
      const lastSeenAt = new Date(Date.now() - 3 * 86_400_000).toISOString();
      fetchWithAuthMock
        .mockResolvedValueOnce(makeJsonResponse({ data: { ...baseAsset, reachability: null, lastSeenAt } }))
        .mockResolvedValueOnce(devicesResponse([{ id: 'dev-42', displayName: 'Agent', status: 'online' }]));

      render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
      await screen.findByTestId('network-device-detail');
      for (const trigger of ['network-detail-open-web-ui', 'network-detail-other-port', 'network-detail-port-proxy-443']) {
        fireEvent.click(screen.getByTestId(trigger));
        expect(await screen.findByTestId('proxy-popover-last-seen')).toHaveTextContent('3 days ago');
        fireEvent.click(screen.getByTestId(trigger));
      }
    });

    it('Other port flags an out-of-range port and disables Connect', async () => {
      fetchWithAuthMock
        .mockResolvedValueOnce(makeJsonResponse({ data: { ...baseAsset, openPorts: [] } }))
        .mockResolvedValueOnce(devicesResponse([{ id: 'dev-42', displayName: 'Agent', status: 'online' }]));

      render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
      await screen.findByTestId('network-device-detail');
      fireEvent.click(screen.getByTestId('network-detail-other-port'));
      const portInput = (await screen.findByTestId('proxy-popover-port')) as HTMLInputElement;
      await screen.findByTestId('proxy-popover-bridge-select');

      expect(screen.queryByTestId('proxy-popover-port-error')).toBeNull();
      fireEvent.change(portInput, { target: { value: '70000' } });
      expect(screen.getByTestId('proxy-popover-port-error')).toBeTruthy();
      expect(portInput.getAttribute('aria-invalid')).toBe('true');
      expect((screen.getByTestId('proxy-popover-connect') as HTMLButtonElement).disabled).toBe(true);
      expect(fetchWithAuthMock.mock.calls.some(([url]) => url === '/tunnels/proxy-connect')).toBe(false);
    });

    it('Other port opens a port that the scan does not cover', async () => {
      const openSpy = vi.spyOn(window, 'open').mockImplementation(() => ({}) as Window);
      fetchWithAuthMock
        .mockResolvedValueOnce(makeJsonResponse({ data: { ...baseAsset, suggestedBridgeDeviceId: 'dev-42' } }))
        .mockResolvedValueOnce(devicesResponse([{ id: 'dev-42', displayName: 'Agent', status: 'online' }]))
        .mockResolvedValueOnce(makeJsonResponse({ tunnel: { id: 'tunnel-2' } }, true, 201));

      render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
      await screen.findByTestId('network-device-detail');

      fireEvent.click(screen.getByTestId('network-detail-other-port'));
      const portInput = (await screen.findByTestId('proxy-popover-port')) as HTMLInputElement;
      expect(portInput.value).toBe('');
      const select = (await screen.findByTestId('proxy-popover-bridge-select')) as HTMLSelectElement;
      await waitFor(() => expect(select.value).toBe('dev-42'));

      fireEvent.change(portInput, { target: { value: '8080' } });
      fireEvent.click(screen.getByTestId('proxy-popover-connect'));

      await waitFor(() =>
        expect(fetchWithAuthMock).toHaveBeenCalledWith('/tunnels/proxy-connect', expect.objectContaining({ method: 'POST' })),
      );
      const call = fetchWithAuthMock.mock.calls.find(([url]) => url === '/tunnels/proxy-connect');
      const body = JSON.parse((call![1] as RequestInit).body as string);
      expect(body).toEqual({
        deviceId: 'dev-42',
        discoveredAssetId: ASSET_ID,
        port: 8080,
        scheme: 'http',
        skipTlsVerify: false,
      });
      await waitFor(() => expect(openSpy).toHaveBeenCalledTimes(1));
      expect((openSpy.mock.calls[0] as [string])[0]).toContain(`target=${encodeURIComponent('10.0.0.2:8080')}`);
      openSpy.mockRestore();
    });

    // #reviewFix5: the popover's port field used to reseed
    // whenever the scanned web port changed for ANY reason — including a
    // background asset refresh landing while the operator has the popover
    // open and has already typed a custom port.
    it('does not change the page chosen in the open popover when a background refresh brings other pages', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        fetchWithAuthMock
          .mockResolvedValueOnce(makeJsonResponse({ data: { ...baseAsset, openPorts: [{ port: 80, service: 'http' }, { port: 443, service: 'https' }] } }))
          .mockResolvedValueOnce(devicesResponse([{ id: 'dev-1', displayName: 'Alpha', status: 'online' }]))
          .mockResolvedValueOnce(
            makeJsonResponse({
              data: { ...baseAsset, openPorts: [{ port: 22, service: 'ssh' }, { port: 8443, service: 'https-alt' }] },
            }),
          ); // background refresh: the only page is 8443 now

        render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
        await screen.findByTestId('network-device-detail');

        fireEvent.click(screen.getByTestId('network-detail-open-web-ui'));
        const select = await screen.findByTestId('proxy-popover-page-select');
        expect(select).toHaveDisplayValue('80 · HTTP');
        fireEvent.change(select, { target: { value: '443/https' } });

        Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
        vi.setSystemTime(Date.now() + 65_000);
        Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));

        await waitFor(() =>
          expect(screen.getByTestId('network-detail-live').textContent).toBe('Asset details refreshed'),
        );

        // The refresh did bring the other page, and the open choice did not follow it.
        expect(screen.getByTestId('network-detail-port-proxy-8443')).toBeInTheDocument();
        expect(screen.getByTestId('proxy-popover-page-select')).toHaveDisplayValue('443 · HTTPS');
      } finally {
        vi.useRealTimers();
      }
    });

    // #reviewFix6: clicking Retry disables the button; browsers then move
    // focus to <body>, escaping the popover's focus containment (jsdom
    // doesn't reproduce that specific move, so this asserts the mitigation
    // instead: focus is pushed into the panel before the button disables).
    it('moves focus into the panel when Retry agents is clicked, before the button disables', async () => {
      fetchWithAuthMock
        .mockResolvedValueOnce(makeJsonResponse({ data: baseAsset }))
        .mockResolvedValueOnce(makeJsonResponse({}, false, 500))
        .mockResolvedValueOnce(devicesResponse([{ id: 'dev-1', displayName: 'Alpha', status: 'online' }]));

      render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
      await screen.findByTestId('network-device-detail');

      fireEvent.click(screen.getByTestId('network-detail-port-proxy-443'));
      const retryButton = await screen.findByTestId('proxy-popover-retry-agents');
      const dialog = screen.getByTestId('network-detail-proxy-popover-443');

      fireEvent.click(retryButton);

      expect(dialog.contains(document.activeElement)).toBe(true);

      await waitFor(() => expect(screen.getByTestId('proxy-popover-bridge-select')).toBeTruthy());
    });

    // #reviewFix7 (P0): the combobox only updated deviceId on an exact label
    // match and otherwise left the PREVIOUS id in place — so the field could
    // show one agent's text while Connect would bridge through a different,
    // stale one.
    it('clears deviceId and flags aria-invalid on unmatched combobox text, recovering on an exact case-insensitive label or id match', async () => {
      const manyDevices = Array.from({ length: 9 }, (_, i) => ({
        id: `dev-${i}`,
        displayName: `Agent ${i}`,
        status: 'online',
      }));
      fetchWithAuthMock
        .mockResolvedValueOnce(makeJsonResponse({ data: { ...baseAsset, suggestedBridgeDeviceId: 'dev-0' } }))
        .mockResolvedValueOnce(devicesResponse(manyDevices));

      render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
      await screen.findByTestId('network-device-detail');

      fireEvent.click(screen.getByTestId('network-detail-port-proxy-443'));
      const input = (await screen.findByTestId('proxy-popover-bridge-select')) as HTMLInputElement;
      await waitFor(() => expect(input.value).toContain('Agent 0'));
      expect(input.getAttribute('aria-invalid')).toBe('false');

      fireEvent.change(input, { target: { value: 'not a real agent' } });
      expect(input.getAttribute('aria-invalid')).toBe('true');
      expect((screen.getByTestId('proxy-popover-connect') as HTMLButtonElement).disabled).toBe(true);

      // Recovers on an exact, case-insensitive label match.
      fireEvent.change(input, { target: { value: 'agent 3' } });
      expect(input.getAttribute('aria-invalid')).toBe('false');
      expect((screen.getByTestId('proxy-popover-connect') as HTMLButtonElement).disabled).toBe(false);

      // Recovers on a match by the device's own id too.
      fireEvent.change(input, { target: { value: 'dev-5' } });
      expect(input.getAttribute('aria-invalid')).toBe('false');
      expect((screen.getByTestId('proxy-popover-connect') as HTMLButtonElement).disabled).toBe(false);
    });

    it('shows an inline message and does not open a tab when the target is disabled for proxy access', async () => {
      const openSpy = vi.spyOn(window, 'open').mockImplementation(() => ({}) as Window);

      fetchWithAuthMock
        .mockResolvedValueOnce(makeJsonResponse({ data: { ...baseAsset, suggestedBridgeDeviceId: 'dev-42' } }))
        .mockResolvedValueOnce(devicesResponse([{ id: 'dev-42', displayName: 'Agent', status: 'online' }]))
        .mockResolvedValueOnce(
          makeJsonResponse({ error: 'This target has been disabled by an administrator', code: 'PROXY_TARGET_DISABLED' }, false, 403),
        );

      render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
      await screen.findByTestId('network-device-detail');

      fireEvent.click(screen.getByTestId('network-detail-port-proxy-443'));
      await screen.findByTestId('proxy-popover-bridge-select');

      fireEvent.click(screen.getByTestId('proxy-popover-connect'));

      await waitFor(() =>
        expect(screen.getByText('An administrator disabled proxy access to this target. Ask them to re-enable it under Settings, Remote access.')).toBeTruthy(),
      );
      expect(openSpy).not.toHaveBeenCalled();
      expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));

      openSpy.mockRestore();
    });

    it('is a labeled non-modal dialog that moves focus in on open and restores it to the trigger on Escape', async () => {
      fetchWithAuthMock
        .mockResolvedValueOnce(makeJsonResponse({ data: baseAsset }))
        .mockResolvedValueOnce(devicesResponse([{ id: 'dev-1', displayName: 'Alpha', status: 'online' }]));

      render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
      await screen.findByTestId('network-device-detail');

      const trigger = screen.getByTestId('network-detail-port-proxy-443');
      expect(trigger.getAttribute('aria-expanded')).toBe('false');

      fireEvent.click(trigger);

      const dialog = await screen.findByTestId('network-detail-proxy-popover-443');
      expect(dialog.getAttribute('role')).toBe('dialog');
      expect(dialog.getAttribute('aria-modal')).toBe('false');
      const labelledBy = dialog.getAttribute('aria-labelledby');
      expect(labelledBy).toBeTruthy();
      expect(document.getElementById(labelledBy!)).toBeTruthy();
      expect(trigger.getAttribute('aria-expanded')).toBe('true');
      expect(trigger.getAttribute('aria-controls')).toBe(dialog.id);

      const bridgeSelect = await screen.findByTestId('proxy-popover-bridge-select');
      await waitFor(() => expect(document.activeElement).toBe(bridgeSelect));

      fireEvent.keyDown(document, { key: 'Escape' });

      await waitFor(() => expect(screen.queryByTestId('network-detail-proxy-popover-443')).toBeNull());
      await waitFor(() => expect(document.activeElement).toBe(trigger));
      expect(trigger.getAttribute('aria-expanded')).toBe('false');
    });

    // #reviewFix9: the popover is aria-modal="false" (a non-modal dialog) but
    // used to hard-trap Tab like a modal. A real Tab key leaving the last
    // control moves focus to whatever the browser's native tab order finds
    // next, which is often outside the popover entirely — for a non-modal
    // dialog that focus move should be allowed to close the popover, not be
    // dragged back in. jsdom doesn't run native Tab traversal, so the
    // resulting focus move is simulated directly via the focusout it
    // produces (matching the real DOM: `focusout` bubbles, `blur` does not).
    it('closes the popover (no hard Tab trap) when focus leaves both the panel and the trigger, without stealing focus back', async () => {
      fetchWithAuthMock
        .mockResolvedValueOnce(makeJsonResponse({ data: baseAsset }))
        .mockResolvedValueOnce(devicesResponse([{ id: 'dev-1', displayName: 'Alpha', status: 'online' }]));

      render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
      await screen.findByTestId('network-device-detail');

      fireEvent.click(screen.getByTestId('network-detail-port-proxy-443'));
      await screen.findByTestId('proxy-popover-bridge-select');
      const connectButton = screen.getByTestId('proxy-popover-connect');

      const outsideButton = document.createElement('button');
      document.body.appendChild(outsideButton);
      outsideButton.focus();
      fireEvent.focusOut(connectButton, { relatedTarget: outsideButton });

      await waitFor(() => expect(screen.queryByTestId('network-detail-proxy-popover-443')).toBeNull());
      // Restoring nothing: focus already moved where the user sent it, so the
      // popover must not steal it back onto the trigger.
      expect(document.activeElement).toBe(outsideButton);

      document.body.removeChild(outsideButton);
    });

    it('does not close when focus moves between two controls inside the panel', async () => {
      fetchWithAuthMock
        .mockResolvedValueOnce(makeJsonResponse({ data: baseAsset }))
        .mockResolvedValueOnce(devicesResponse([{ id: 'dev-1', displayName: 'Alpha', status: 'online' }]));

      render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
      await screen.findByTestId('network-device-detail');

      fireEvent.click(screen.getByTestId('network-detail-port-proxy-443'));
      const bridgeSelect = await screen.findByTestId('proxy-popover-bridge-select');
      const schemeSelect = screen.getByTestId('proxy-popover-scheme-select');

      fireEvent.focusOut(bridgeSelect, { relatedTarget: schemeSelect });

      expect(screen.getByTestId('network-detail-proxy-popover-443')).toBeTruthy();
    });

    // Chrome fires `focusout` with a null relatedTarget when the focused
    // control is disabled (Connect flips to disabled the moment it is
    // pressed) or removed from the DOM. Neither is the user leaving the
    // popover, so a focus-loss with nowhere-to-go must not close it —
    // otherwise Connect closes its own popover mid-request and the sticky
    // inline errors (MFA / target disabled) can never be seen.
    it('stays open when focus is lost with no related target (disabled Connect, not a real Tab-away)', async () => {
      fetchWithAuthMock
        .mockResolvedValueOnce(makeJsonResponse({ data: baseAsset }))
        .mockResolvedValueOnce(devicesResponse([{ id: 'dev-1', displayName: 'Alpha', status: 'online' }]));

      render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
      await screen.findByTestId('network-device-detail');

      fireEvent.click(screen.getByTestId('network-detail-port-proxy-443'));
      await screen.findByTestId('proxy-popover-bridge-select');
      const connectButton = screen.getByTestId('proxy-popover-connect');
      connectButton.focus();

      fireEvent.focusOut(connectButton, { relatedTarget: null });

      expect(screen.getByTestId('network-detail-proxy-popover-443')).toBeTruthy();
    });

    // Companion to the case above: once the failed request settles and
    // Connect re-enables, the browser has already dropped focus to <body>
    // (disabled controls can't hold it). Put it back on Connect so a
    // keyboard user who pressed Enter can read the toast and retry in place.
    it('returns focus to Connect after a failed connect', async () => {
      fetchWithAuthMock
        .mockResolvedValueOnce(makeJsonResponse({ data: baseAsset }))
        .mockResolvedValueOnce(devicesResponse([{ id: 'dev-1', displayName: 'Alpha', status: 'online' }]))
        .mockResolvedValueOnce(makeJsonResponse({ error: 'Agent is not connected' }, false, 400));

      render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
      await screen.findByTestId('network-device-detail');

      fireEvent.click(screen.getByTestId('network-detail-port-proxy-443'));
      const select = (await screen.findByTestId('proxy-popover-bridge-select')) as HTMLSelectElement;
      await waitFor(() => expect(select.value).toBe('dev-1'));
      const connectButton = screen.getByTestId('proxy-popover-connect');
      connectButton.focus();
      // jsdom never drops focus off a disabled control the way Chrome does,
      // so assert the explicit refocus call rather than activeElement.
      const focusSpy = vi.spyOn(connectButton, 'focus');
      fireEvent.click(connectButton);
      fireEvent.focusOut(connectButton, { relatedTarget: null });

      await waitFor(() => expect(connectButton).not.toBeDisabled());
      expect(screen.getByTestId('network-detail-proxy-popover-443')).toBeTruthy();
      await waitFor(() => expect(focusSpy).toHaveBeenCalled());
    });

    it('breadcrumb back link returns to the Devices list filtered to network devices', async () => {
      fetchWithAuthMock
        .mockResolvedValueOnce(makeJsonResponse({ data: baseAsset }))
        .mockResolvedValueOnce(devicesResponse([]));
      render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
      await screen.findByTestId('network-device-detail');
      const back = screen.getByRole('link', { name: 'Devices & Assets' });
      expect(back.getAttribute('href')).toBe('/devices#class=network');
    });

    it('sends skipTlsVerify only when HTTPS is chosen and the self-signed box is ticked', async () => {
      vi.spyOn(window, 'open').mockImplementation(() => ({}) as Window);
      fetchWithAuthMock
        .mockResolvedValueOnce(makeJsonResponse({ data: { ...baseAsset, suggestedBridgeDeviceId: 'dev-42' } }))
        .mockResolvedValueOnce(devicesResponse([{ id: 'dev-42', displayName: 'Agent', status: 'online' }]))
        .mockResolvedValueOnce(makeJsonResponse({ tunnel: { id: 'tunnel-2' } }, true, 201));

      render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
      await screen.findByTestId('network-device-detail');
      fireEvent.click(screen.getByTestId('network-detail-port-proxy-443'));
      const select = (await screen.findByTestId('proxy-popover-bridge-select')) as HTMLSelectElement;
      await waitFor(() => expect(select.value).toBe('dev-42'));
      expect((screen.getByTestId('proxy-popover-scheme-select') as HTMLSelectElement).value).toBe('https');
      fireEvent.click(screen.getByLabelText(/self-signed certificate/i));
      fireEvent.click(screen.getByTestId('proxy-popover-connect'));

      await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalledWith('/tunnels/proxy-connect', expect.anything()));
      const call = fetchWithAuthMock.mock.calls.find(([url]) => url === '/tunnels/proxy-connect');
      expect(JSON.parse((call![1] as RequestInit).body as string).skipTlsVerify).toBe(true);
    });

    it('shows the MFA inline message when the server answers MFA_REQUIRED', async () => {
      fetchWithAuthMock
        .mockResolvedValueOnce(makeJsonResponse({ data: { ...baseAsset, suggestedBridgeDeviceId: 'dev-42' } }))
        .mockResolvedValueOnce(devicesResponse([{ id: 'dev-42', displayName: 'Agent', status: 'online' }]))
        .mockResolvedValueOnce(makeJsonResponse({ error: 'Step-up required', code: 'MFA_REQUIRED' }, false, 403));

      render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
      await screen.findByTestId('network-device-detail');
      fireEvent.click(screen.getByTestId('network-detail-port-proxy-443'));
      const select = (await screen.findByTestId('proxy-popover-bridge-select')) as HTMLSelectElement;
      await waitFor(() => expect(select.value).toBe('dev-42'));
      fireEvent.click(screen.getByTestId('proxy-popover-connect'));

      const alert = await screen.findByRole('alert');
      expect(alert.textContent).toMatch(/two-factor/i);
      expect(screen.getByTestId('network-detail-proxy-popover-443')).toBeTruthy();
    });

    // #reviewFix8: announce() set the same string twice in a row — React
    // bails out on the no-op state update, so the live region's DOM text
    // never actually changes and a screen reader never hears the repeat.
    it('re-announces an identical live-region message as a fresh, observable DOM mutation', async () => {
      const openSpy = vi.spyOn(window, 'open').mockImplementation(() => ({}) as Window);
      fetchWithAuthMock
        .mockResolvedValueOnce(makeJsonResponse({ data: { ...baseAsset, suggestedBridgeDeviceId: 'dev-42' } }))
        .mockResolvedValueOnce(devicesResponse([{ id: 'dev-42', displayName: 'Agent', status: 'online' }]))
        .mockResolvedValueOnce(makeJsonResponse({ tunnel: { id: 'tunnel-a' } }, true, 201))
        .mockResolvedValueOnce(makeJsonResponse({ tunnel: { id: 'tunnel-b' } }, true, 201));

      render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
      await screen.findByTestId('network-device-detail');

      fireEvent.click(screen.getByTestId('network-detail-port-proxy-443'));
      let select = (await screen.findByTestId('proxy-popover-bridge-select')) as HTMLSelectElement;
      await waitFor(() => expect(select.value).toBe('dev-42'));
      fireEvent.click(screen.getByTestId('proxy-popover-connect'));

      await waitFor(() =>
        expect(screen.getByTestId('network-detail-live').textContent).toBe('Web UI opened in a new tab'),
      );

      const liveRegion = screen.getByTestId('network-detail-live');
      let mutationCount = 0;
      const observer = new MutationObserver(() => {
        mutationCount++;
      });
      observer.observe(liveRegion, { childList: true, characterData: true, subtree: true });

      // Reopen and connect again — the announced message is byte-identical to
      // the first time.
      fireEvent.click(screen.getByTestId('network-detail-port-proxy-443'));
      select = (await screen.findByTestId('proxy-popover-bridge-select')) as HTMLSelectElement;
      await waitFor(() => expect(select.value).toBe('dev-42'));
      fireEvent.click(screen.getByTestId('proxy-popover-connect'));

      await waitFor(() => expect(mutationCount).toBeGreaterThan(0));
      // announce() clears the region synchronously and re-sets the message on
      // a 0ms timer, so the first observed mutation is the CLEAR. Reading the
      // text synchronously here raced that timer and read '' under CI load
      // (reddened a main run on 2026-09-08) — wait for the re-set instead.
      await waitFor(() => expect(liveRegion.textContent).toBe('Web UI opened in a new tab'));
      // Two mutations = clear + re-set: proves the repeat was a real DOM change,
      // not a bailed-out no-op state update.
      expect(mutationCount).toBeGreaterThanOrEqual(2);

      observer.disconnect();
      openSpy.mockRestore();
    });

    it('announces "Web UI opened in a new tab" to the live region once Connect succeeds', async () => {
      const openSpy = vi.spyOn(window, 'open').mockImplementation(() => ({}) as Window);
      fetchWithAuthMock
        .mockResolvedValueOnce(
          makeJsonResponse({ data: { ...baseAsset, suggestedBridgeDeviceId: 'dev-42' } }),
        )
        .mockResolvedValueOnce(devicesResponse([{ id: 'dev-42', displayName: 'Agent', status: 'online' }]))
        .mockResolvedValueOnce(makeJsonResponse({ tunnel: { id: 'tunnel-9' } }, true, 201));

      render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
      await screen.findByTestId('network-device-detail');

      fireEvent.click(screen.getByTestId('network-detail-port-proxy-443'));
      const select = (await screen.findByTestId('proxy-popover-bridge-select')) as HTMLSelectElement;
      await waitFor(() => expect(select.value).toBe('dev-42'));

      fireEvent.click(screen.getByTestId('proxy-popover-connect'));

      await waitFor(() =>
        expect(screen.getByTestId('network-detail-live').textContent).toBe('Web UI opened in a new tab'),
      );

      openSpy.mockRestore();
    });
  });

  describe('stat strip', () => {
    it('renders ping and open ports, leaving reachability and poll age to the badge and card', async () => {
      fetchWithAuthMock.mockResolvedValueOnce(
        makeJsonResponse({
          data: { ...baseAsset, linkedDeviceId: 'dev-9', linkedDeviceName: 'agent-host' },
        }),
      );

      render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
      await screen.findByTestId('network-device-detail');

      const stats = screen.getByTestId('network-detail-stats');
      expect(stats.textContent).toContain('2.4 ms');
      expect(stats.textContent).not.toContain('Responding');
      expect(screen.queryByTestId('network-detail-stat-last-poll')).toBeNull();
      expect(screen.getByTestId('network-device-status')).toHaveTextContent('Responding · SNMP');
      // baseAsset.openPorts has 2 entries.
      expect(screen.getByTestId('network-detail-stat-ports').textContent).toContain('2');

      expect(screen.queryByTestId('network-detail-stat-linked')).toBeNull();
    });

    it('renders 0 (not a dash) for the open-ports stat when the asset has no open ports', async () => {
      fetchWithAuthMock.mockResolvedValueOnce(
        makeJsonResponse({ data: { ...baseAsset, openPorts: [] } }),
      );

      render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
      await screen.findByTestId('network-device-detail');

      expect(screen.getByTestId('network-detail-stat-ports').textContent).toContain('0');
    });

    it('clicking the open-ports stat switches to the overview tab and scrolls the ports section into view', async () => {
      fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse({ data: baseAsset }));
      render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
      await screen.findByTestId('network-device-detail');

      openMonitoringTab();
      await screen.findByTestId('network-detail-monitoring');

      fireEvent.click(screen.getByTestId('network-detail-stat-ports'));

      await screen.findByTestId('network-detail-overview');
      await waitFor(() => expect(scrollWithinNearest).toHaveBeenCalledWith(screen.getByTestId('network-detail-ports'), { block: 'start' }));
    });

    it('omits the linked-device stat when the asset is unlinked', async () => {
      fetchWithAuthMock.mockResolvedValueOnce(
        makeJsonResponse({ data: { ...baseAsset, linkedDeviceId: null } }),
      );

      render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
      await screen.findByTestId('network-device-detail');

      expect(screen.queryByTestId('network-detail-stat-linked')).toBeNull();
      const stats = screen.getByTestId('network-detail-stats');
      expect(stats.textContent).not.toContain('Linked device');
    });

    it('colors the ping value using the same thresholds as the discovery list', async () => {
      fetchWithAuthMock.mockResolvedValueOnce(
        makeJsonResponse({ data: { ...baseAsset, responseTimeMs: 2.4 } }),
      );

      render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
      await screen.findByTestId('network-device-detail');

      // 2.4ms falls in the fastest tier (pingColor thresholds in pingFormat.ts).
      expect(screen.getByTestId('network-detail-ping').className).toContain('text-success');
    });

    it('does not show an "as of" line when the asset has no last-seen timestamp', async () => {
      fetchWithAuthMock.mockResolvedValueOnce(
        makeJsonResponse({ data: { ...baseAsset, lastSeenAt: null, firstSeenAt: null } }),
      );

      render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
      await screen.findByTestId('network-device-detail');

      const stats = screen.getByTestId('network-detail-stats');
      expect(stats.textContent).not.toMatch(/as of/i);
    });
  });

  describe('hardening: loading, SNMP, ports, and background refresh', () => {
    it('shows a layout-matching loading skeleton (not a blank shell) before the asset loads', async () => {
      let resolveFetch!: (value: Response) => void;
      fetchWithAuthMock.mockImplementationOnce(
        () => new Promise((resolve) => { resolveFetch = resolve; }),
      );

      render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
      expect(screen.getByTestId('network-device-detail-loading')).toBeTruthy();
      expect(screen.queryByTestId('network-device-detail')).toBeNull();

      resolveFetch(makeJsonResponse({ data: baseAsset }));
      await screen.findByTestId('network-device-detail');
      expect(screen.queryByTestId('network-device-detail-loading')).toBeNull();
    });

    it('renders SNMP field labels from locale, including the Object ID (OID) field', async () => {
      fetchWithAuthMock
        .mockResolvedValueOnce(
          makeJsonResponse({
            data: {
              ...baseAsset,
              snmpData: { sysName: 'core-switch-01', sysDescr: 'Cisco IOS', sysObjectId: '1.3.6.1.4.1.9.1' },
            },
          }),
        )
        .mockResolvedValueOnce(devicesResponse([]));

      render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
      await screen.findByTestId('network-device-detail');

      const snmp = screen.getByTestId('network-detail-snmp');
      expect(snmp.textContent).toContain('System name');
      expect(snmp.textContent).toContain('Description');
      expect(snmp.textContent).toContain('Object ID (OID)');
      expect(snmp.textContent).toContain('1.3.6.1.4.1.9.1');
    });

    it('clamps a long SNMP value behind a Show more / Show less toggle', async () => {
      const longDescr = 'x'.repeat(250);
      fetchWithAuthMock
        .mockResolvedValueOnce(makeJsonResponse({ data: { ...baseAsset, snmpData: { sysDescr: longDescr } } }))
        .mockResolvedValueOnce(devicesResponse([]));

      render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
      await screen.findByTestId('network-device-detail');

      const toggle = screen.getByTestId('snmp-value-toggle-sysDescr');
      expect(toggle.textContent).toBe('Show more');
      expect(screen.getByTestId('network-detail-snmp').textContent).not.toContain(longDescr);

      fireEvent.click(toggle);
      expect(screen.getByTestId('network-detail-snmp').textContent).toContain(longDescr);
      expect(screen.getByTestId('snmp-value-toggle-sysDescr').textContent).toBe('Show less');
    });

    it('caps open-port chips at 12 with a Show all / Show fewer toggle', async () => {
      const manyPorts = Array.from({ length: 15 }, (_, i) => ({ port: 20000 + i, service: 'custom' }));
      fetchWithAuthMock
        .mockResolvedValueOnce(makeJsonResponse({ data: { ...baseAsset, openPorts: manyPorts } }))
        .mockResolvedValueOnce(devicesResponse([]));

      render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
      await screen.findByTestId('network-device-detail');

      const ports = screen.getByTestId('network-detail-ports');
      expect(ports.textContent).toContain('20000');
      expect(ports.textContent).not.toContain('20014');

      const toggle = screen.getByTestId('network-detail-ports-toggle');
      expect(toggle.textContent).toContain('Show all (15)');

      fireEvent.click(toggle);
      expect(screen.getByTestId('network-detail-ports').textContent).toContain('20014');
      expect(screen.getByTestId('network-detail-ports-toggle').textContent).toBe('Show fewer');
    });

    // #reviewFix2: portsExpanded used to live inside OpenPortsSection, which
    // unmounts when the Monitoring tab is active — so "Show all" silently
    // reset on every tab round-trip.
    it('keeps "Show all" ports expanded across a tab switch and back (state lifted to the page)', async () => {
      const manyPorts = Array.from({ length: 15 }, (_, i) => ({ port: 20000 + i, service: 'custom' }));
      fetchWithAuthMock
        .mockResolvedValueOnce(makeJsonResponse({ data: { ...baseAsset, openPorts: manyPorts } }))
        .mockResolvedValueOnce(devicesResponse([]));

      render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
      await screen.findByTestId('network-device-detail');

      fireEvent.click(screen.getByTestId('network-detail-ports-toggle'));
      expect(screen.getByTestId('network-detail-ports').textContent).toContain('20014');

      openMonitoringTab();
      await screen.findByTestId('network-detail-monitoring');

      fireEvent.click(screen.getByTestId('network-detail-tab-overview'));
      await screen.findByTestId('network-detail-overview');

      expect(screen.getByTestId('network-detail-ports').textContent).toContain('20014');
      expect(screen.getByTestId('network-detail-ports-toggle').textContent).toBe('Show fewer');
    });

    it('shows an "Unencrypted" warning badge on a risky plaintext port instead of an Open button', async () => {
      fetchWithAuthMock
        .mockResolvedValueOnce(
          makeJsonResponse({
            data: { ...baseAsset, openPorts: [{ port: 21, service: 'ftp' }, { port: 443, service: 'https' }] },
          }),
        )
        .mockResolvedValueOnce(devicesResponse([]));

      render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
      await screen.findByTestId('network-device-detail');

      const ports = screen.getByTestId('network-detail-ports');
      expect(ports.textContent).toContain('FTP');
      expect(ports.textContent).toContain('Unencrypted');
      expect(screen.queryByTestId('network-detail-port-proxy-21')).toBeNull();
    });

    // The insecure-port hint used to be reachable only as a `title` attribute
    // on a non-focusable span — invisible to a keyboard-only operator. It must
    // now render as visible text in the DOM.
    it('renders the insecure-port hint as visible text for a telnet row, not just a title', async () => {
      fetchWithAuthMock
        .mockResolvedValueOnce(
          makeJsonResponse({ data: { ...baseAsset, openPorts: [{ port: 23, service: 'telnet' }] } }),
        )
        .mockResolvedValueOnce(devicesResponse([]));

      render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
      await screen.findByTestId('network-device-detail');

      expect(
        screen.getByText('This service sends credentials in clear text. Disable it on the asset if you can.'),
      ).toBeTruthy();
    });

    it('shows a muted kind label for a non-web, non-risky port', async () => {
      fetchWithAuthMock
        .mockResolvedValueOnce(
          makeJsonResponse({ data: { ...baseAsset, openPorts: [{ port: 3389, service: 'rdp' }] } }),
        )
        .mockResolvedValueOnce(devicesResponse([]));

      render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
      await screen.findByTestId('network-device-detail');

      const ports = screen.getByTestId('network-detail-ports');
      expect(ports.textContent).toContain('RDP');
      expect(ports.textContent).toContain('Remote access');
    });

    // #stepE cleanup: 'other' is the catch-all kind for uncatalogued/plain
    // ports (e.g. DNS) — it must render no kind label at all, and never
    // consult a locale key to do it (the empty `ports.kind.other` key was
    // removed from every locale file).
    it('renders no kind label, badge, or Open button for an "other" port (e.g. DNS)', async () => {
      fetchWithAuthMock
        .mockResolvedValueOnce(
          makeJsonResponse({ data: { ...baseAsset, openPorts: [{ port: 53, service: 'dns' }] } }),
        )
        .mockResolvedValueOnce(devicesResponse([]));

      render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
      await screen.findByTestId('network-device-detail');

      const ports = screen.getByTestId('network-detail-ports');
      expect(ports.textContent).toContain('DNS');
      expect(ports.textContent).not.toContain('Unencrypted');
      // No stray key-as-label text and no proxy trigger for this port.
      expect(ports.textContent).not.toMatch(/kind\.other/);
      expect(screen.queryByTestId('network-detail-port-proxy-53')).toBeNull();
    });

    it('shows the open port count in the section title', async () => {
      fetchWithAuthMock
        .mockResolvedValueOnce(makeJsonResponse({ data: baseAsset }))
        .mockResolvedValueOnce(devicesResponse([]));

      render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
      await screen.findByTestId('network-device-detail');

      expect(screen.getByTestId('network-detail-ports-count').textContent).toBe('2');
    });

    it('sorts open ports ascending by port number regardless of scan order', async () => {
      fetchWithAuthMock
        .mockResolvedValueOnce(
          makeJsonResponse({
            data: {
              ...baseAsset,
              openPorts: [
                { port: 443, service: 'https' },
                { port: 22, service: 'ssh' },
                { port: 8080, service: 'http-alt' },
              ],
            },
          }),
        )
        .mockResolvedValueOnce(devicesResponse([]));

      render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
      await screen.findByTestId('network-device-detail');

      const portNumbers = Array.from(
        screen.getByTestId('network-detail-ports').querySelectorAll('[data-testid="network-detail-port-number"]'),
      ).map((el) => el.textContent);
      expect(portNumbers).toEqual(['22', '443', '8080']);
    });

    it('renders duplicate-port entries with stable unique keys and no React key warning', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const dupPorts = [
        { port: 443, service: 'https' },
        { port: 443, service: 'https-alt' },
      ];
      fetchWithAuthMock
        .mockResolvedValueOnce(makeJsonResponse({ data: { ...baseAsset, openPorts: dupPorts } }))
        .mockResolvedValueOnce(devicesResponse([]));

      render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
      await screen.findByTestId('network-device-detail');

      const keyWarning = errorSpy.mock.calls.some(([msg]) => typeof msg === 'string' && /key/i.test(msg));
      expect(keyWarning).toBe(false);
      errorSpy.mockRestore();
    });

    it('treats a whitespace-only field value as empty', async () => {
      fetchWithAuthMock.mockResolvedValueOnce(
        makeJsonResponse({ data: { ...baseAsset, osFingerprint: '   ' } }),
      );

      render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
      await screen.findByTestId('network-device-detail');

      const label = screen.getByText('OS fingerprint');
      const dd = label.parentElement?.querySelector('dd');
      expect(dd?.textContent).toBe('—Not reported');
    });

    it('re-fetches the asset in place (no skeleton) after the tab is hidden 60+ seconds and becomes visible again', async () => {
      // Only `Date` is faked — `setTimeout` stays real so `waitFor`/`findBy*`
      // (which poll on real timers) keep working without extra `act()`
      // plumbing; only the elapsed-hidden-time math needs a virtual clock.
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        fetchWithAuthMock
          .mockResolvedValueOnce(makeJsonResponse({ data: baseAsset }))
          .mockResolvedValueOnce(devicesResponse([]))
          .mockResolvedValueOnce(makeJsonResponse({ data: { ...baseAsset, label: 'Refreshed Switch' } }));

        render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
        await screen.findByTestId('network-device-detail');

        Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));

        vi.setSystemTime(Date.now() + 65_000);

        Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));

        await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalledTimes(3));
        expect(fetchWithAuthMock.mock.calls[2][0]).toBe(`/discovery/assets/${ASSET_ID}`);
        // Background refresh must not show the skeleton or drop existing content.
        expect(screen.queryByTestId('network-device-detail-loading')).toBeNull();
        expect(screen.getByTestId('network-device-detail')).toBeTruthy();
        // It's otherwise silent, so screen reader users hear it happened.
        await waitFor(() =>
          expect(screen.getByTestId('network-detail-live').textContent).toBe('Asset details refreshed'),
        );
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not re-fetch when hidden for less than 60 seconds', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        fetchWithAuthMock
          .mockResolvedValueOnce(makeJsonResponse({ data: baseAsset }))
          .mockResolvedValueOnce(devicesResponse([]));

        render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
        await screen.findByTestId('network-device-detail');

        Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));

        vi.setSystemTime(Date.now() + 5_000);

        Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));

        // Give any (incorrect) async refetch a real tick to fire before
        // asserting its absence — `setTimeout` is real in this test.
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(fetchWithAuthMock).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it('shows BMC host association and agent provenance on the read-only overview', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse({
      data: { ...baseAsset, linkedDeviceId: 'dev-9', linkedDeviceName: 'agent-host', linkSource: 'agent_report' },
    }));
    render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
    const link = await screen.findByTestId('network-detail-linked-device');
    expect(link).toHaveAttribute('href', '/devices/dev-9');
    expect(link).toHaveTextContent('Management controller for agent-host');
    expect(link).not.toHaveTextContent('Same device as');
    expect(screen.getByTestId('network-detail-link-provenance')).toHaveTextContent('reported by host agent');
  });

  it('opens #topology with passive reads and resolves the canonical inventory binding', async () => {
    window.location.hash = '#topology';
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    fetchWithAuthMock.mockImplementation(async (url: string) => {
      if (url === `/discovery/assets/${ASSET_ID}`) return makeJsonResponse({ data: { ...baseAsset, siteId: SITE } });
      if (url.endsWith('/settings')) return makeJsonResponse(topologySettingsFixture());
      if (url.includes('/nodes?')) return makeJsonResponse({ siteId: SITE, graphRevision: '1', total: 1, nodes: topologyGraphFixture().nodes, cursor: null });
      if (url.includes('/graph?')) return makeJsonResponse(topologyGraphFixture());
      return makeJsonResponse({ data: [] });
    });
    const { unmount } = render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
    try {
      expect(await screen.findByTestId('topology-explorer', {}, { timeout: 8000 })).toBeVisible();
      expect(await screen.findByTestId('topology-health-internet')).toHaveTextContent('Not measured');
      expect(fetchWithAuthMock.mock.calls.some(([url]) => String(url).includes(`focusNodeId=${NODE}`))).toBe(true);
      // Opening the map is passive: nothing but GETs leaves the page.
      expect(fetchWithAuthMock.mock.calls.every(([, options]) => !options?.method || options.method === 'GET')).toBe(true);
    } finally {
      unmount();
      vi.unstubAllGlobals();
      window.location.hash = '';
    }
  });
});

// #7215: write actions are now gated on the caller's permissions. These suites
// exercise the actions themselves, so grant everything; the role-aware
// behaviour is covered in the *.permissions.test.tsx suites.
vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [{ resource: '*', action: '*' }], can: () => true }),
  hasPermission: () => true,
}));
