import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import AlertsPage from './AlertsPage';
import { fetchWithAuth } from '../../stores/auth';
import type { FilterConditionGroup } from '@breeze/shared';
import { encodeListFilter } from '../shared/list/listFilterCodec';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: vi.fn(),
}));

const showToast = vi.fn();
vi.mock('../shared/Toast', () => ({ showToast: (a: unknown) => showToast(a) }));

const navigateTo = vi.fn();
vi.mock('@/lib/navigation', () => ({ navigateTo: (...args: unknown[]) => navigateTo(...args) }));

// A device filter, as a link or the filter bar sets it.
const DEVICE_ONLINE = { operator: 'AND', conditions: [{ field: 'device.status', operator: 'equals', value: 'online' }] } as FilterConditionGroup;
const openHash = (hash: string) => act(() => { window.location.hash = hash; window.dispatchEvent(new HashChangeEvent('hashchange')); });
const applyDeviceFilter = () => openHash(`filters=${encodeListFilter(DEVICE_ONLINE)}`);

// Pin the org-scope selectors so the page doesn't try to read a real store.
// `mockCurrentOrgId` is mutable so a test can simulate an org switch (a rerender
// re-runs the selector and picks up the new value); it resets to 'org-1' before
// every test via the file-level beforeEach below.
let mockCurrentOrgId: string | null = 'org-1';
// Fields beyond orgScope/currentOrgId satisfy useOrgScope() (#4147/sweep A3
// gate): `mockOrganizationsLoaded` starts true (scope pre-resolved) so
// existing tests keep seeing exactly one /alerts fetch on mount; a dedicated
// test below flips it to simulate the unresolved window.
let mockOrganizationsLoaded = true;
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector: (s: {
    orgScope: string;
    currentOrgId: string | null;
    allOrgs: boolean;
    error: string | null;
    organizationsLoaded: boolean;
    organizations: unknown[];
  }) => unknown) =>
    selector({
      orgScope: 'current',
      currentOrgId: mockCurrentOrgId,
      allOrgs: false,
      error: null,
      organizationsLoaded: mockOrganizationsLoaded,
      organizations: [],
    })
}));

beforeEach(() => {
  mockCurrentOrgId = 'org-1';
  mockOrganizationsLoaded = true;
  window.location.hash = '';
});

const fetchMock = vi.mocked(fetchWithAuth);

const ALERT_ID = '5d4c3b2a-1111-4222-8333-444455556666';
/** An entry of the row's menu, which it opens. */
const menuEntry = async (name: string) => {
  const trigger = await screen.findByTestId(`alert-menu-${ALERT_ID}`);
  if (trigger.getAttribute('aria-expanded') !== 'true') fireEvent.click(trigger);
  return screen.findByRole('menuitem', { name });
};

const makeJsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload)
  }) as unknown as Response;

const activeAlert = {
  id: ALERT_ID,
  title: 'High CPU on SRV-01',
  message: 'CPU above 95% for 5 minutes',
  severity: 'critical',
  status: 'active',
  deviceId: 'device-1',
  deviceName: 'SRV-01',
  triggeredAt: new Date().toISOString()
};

const remediationFlags = (enabled: boolean, alertCorrelationEnabled = true) => ({
  mlFeatureFlags: {
    'ml.alert_correlation.enabled': {
      flag: 'ml.alert_correlation.enabled',
      enabled: alertCorrelationEnabled,
      defaultEnabled: false,
      source: 'org_settings',
    },
    'ml.remediation_suggestions.enabled': {
      flag: 'ml.remediation_suggestions.enabled',
      enabled,
      defaultEnabled: false,
      source: 'org_settings',
    },
  },
});

/** A promise we can resolve from the test body to simulate a slow ack. */
function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('AlertsPage — acknowledge in-flight feedback', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('shows an in-flight spinner on the acked row while the request is pending, then a success toast', async () => {
    const ackDeferred = deferred<Response>();

    fetchMock.mockImplementation((input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if ((url === '/alerts' || url.startsWith('/alerts?')) && method === 'GET') {
        return Promise.resolve(makeJsonResponse({ data: [activeAlert] }));
      }
      if (url.startsWith('/devices/options?') && method === 'GET') {
        return Promise.resolve(makeJsonResponse({ data: [] }));
      }
      if (url === `/alerts/${ALERT_ID}/acknowledge` && method === 'POST') {
        // Deliberately do NOT resolve yet — this models the ~19s ack.
        return ackDeferred.promise;
      }
      return Promise.resolve(makeJsonResponse({ error: 'unexpected' }, false, 404));
    });

    render(<AlertsPage />);

    // Wait for the alert row to render.
    const ackButton = await screen.findByRole('button', { name: /Acknowledge: High CPU on SRV-01/i });
    const row = ackButton.closest('tr')!;

    // Click Ack — the request is now in flight (deferred, unresolved).
    fireEvent.click(ackButton);

    // While in flight, the row must surface a spinner; its button stays and waits.
    await waitFor(() => {
      expect(within(row).getByRole('button', { name: /Acknowledge:/i })).toHaveAttribute('aria-disabled', 'true');
    });
    expect(row.querySelector('.animate-spin')).toBeInTheDocument();

    // No success toast yet — the request hasn't returned.
    expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));

    // Resolve the ack.
    ackDeferred.resolve(makeJsonResponse({ success: true }));

    await waitFor(() => {
      expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
    });
  });

  it('disables the AlertDetails Acknowledge button and shows a spinner while the request is pending', async () => {
    const ackDeferred = deferred<Response>();

    fetchMock.mockImplementation((input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if ((url === '/alerts' || url.startsWith('/alerts?')) && method === 'GET') {
        return Promise.resolve(makeJsonResponse({ data: [activeAlert] }));
      }
      if (url.startsWith('/devices/options?') && method === 'GET') {
        return Promise.resolve(makeJsonResponse({ data: [] }));
      }
      if (url === `/alerts/${ALERT_ID}` && method === 'GET') {
        // Detail-panel fetch (status/notification history).
        return Promise.resolve(makeJsonResponse({ statusHistory: [], notificationHistory: [] }));
      }
      if (url === '/config/ml-feature-flags' && method === 'GET') {
        return Promise.resolve(makeJsonResponse(remediationFlags(true)));
      }
      if (url === `/remediation-suggestions?sourceType=alert&sourceId=${ALERT_ID}&limit=5` && method === 'GET') {
        return Promise.resolve(makeJsonResponse({ data: [] }));
      }
      if (url === `/alerts/${ALERT_ID}/acknowledge` && method === 'POST') {
        return ackDeferred.promise;
      }
      return Promise.resolve(makeJsonResponse({ error: 'unexpected' }, false, 404));
    });

    render(<AlertsPage />);

    // Open the slide-over by clicking the row.
    const row = (await screen.findByText('High CPU on SRV-01')).closest('tr')!;
    fireEvent.click(row);

    // The detail panel's Acknowledge button (full word, distinct from the row "Ack").
    const dialog = await screen.findByRole('dialog');
    const detailAck = within(dialog).getByRole('button', { name: /^Acknowledge$/i });
    expect(detailAck).not.toBeDisabled();

    fireEvent.click(detailAck);

    // In flight: button disabled + spinner present in the dialog footer.
    await waitFor(() => expect(detailAck).toBeDisabled());
    expect(dialog.querySelector('.animate-spin')).toBeInTheDocument();

    ackDeferred.resolve(makeJsonResponse({ success: true }));
    await waitFor(() => {
      expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
    });
  });

  it('loads and generates suggested fixes from the selected alert', async () => {
    fetchMock.mockImplementation((input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if ((url === '/alerts' || url.startsWith('/alerts?')) && method === 'GET') {
        return Promise.resolve(makeJsonResponse({ data: [activeAlert] }));
      }
      if (url.startsWith('/devices/options?') && method === 'GET') {
        return Promise.resolve(makeJsonResponse({ data: [] }));
      }
      if (url === `/alerts/${ALERT_ID}` && method === 'GET') {
        return Promise.resolve(makeJsonResponse({ statusHistory: [], notificationHistory: [] }));
      }
      if (url === '/config/ml-feature-flags' && method === 'GET') {
        return Promise.resolve(makeJsonResponse(remediationFlags(true)));
      }
      if (url === `/remediation-suggestions?sourceType=alert&sourceId=${ALERT_ID}&limit=5` && method === 'GET') {
        return Promise.resolve(makeJsonResponse({ data: [] }));
      }
      if (url === '/remediation-suggestions/generate' && method === 'POST') {
        return Promise.resolve(makeJsonResponse({ data: [] }));
      }
      return Promise.resolve(makeJsonResponse({ error: `unexpected ${method} ${url}` }, false, 404));
    });

    render(<AlertsPage />);

    fireEvent.click((await screen.findByText('High CPU on SRV-01')).closest('tr')!);

    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByText('Suggested Fixes');
    expect(fetchMock).toHaveBeenCalledWith(`/remediation-suggestions?sourceType=alert&sourceId=${ALERT_ID}&limit=5`);

    fireEvent.click(within(dialog).getByRole('button', { name: /^Generate$/i }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/remediation-suggestions/generate',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ sourceType: 'alert', sourceId: ALERT_ID, limit: 3 }),
        }),
      );
    });
  });

  it('surfaces an error toast when the acknowledge request fails', async () => {
    fetchMock.mockImplementation((input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if ((url === '/alerts' || url.startsWith('/alerts?')) && method === 'GET') {
        return Promise.resolve(makeJsonResponse({ data: [activeAlert] }));
      }
      if (url.startsWith('/devices/options?') && method === 'GET') {
        return Promise.resolve(makeJsonResponse({ data: [] }));
      }
      if (url === `/alerts/${ALERT_ID}/acknowledge` && method === 'POST') {
        return Promise.resolve(makeJsonResponse({ error: 'boom' }, false, 500));
      }
      return Promise.resolve(makeJsonResponse({ error: 'unexpected' }, false, 404));
    });

    render(<AlertsPage />);
    const ackButton = await screen.findByRole('button', { name: /Acknowledge: High CPU on SRV-01/i });
    fireEvent.click(ackButton);

    await waitFor(() => {
      expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    });
    expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
  });

  it('shows grouped alert count and noise reduction in the alert list', async () => {
    fetchMock.mockImplementation((input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if ((url === '/alerts' || url.startsWith('/alerts?')) && method === 'GET') {
        return Promise.resolve(makeJsonResponse({
          data: [{
            ...activeAlert,
            deviceName: undefined,
            deviceHostname: 'SRV-01',
            correlationGroupId: '6f5e4d3c-2222-4333-8444-555566667777',
            correlationRole: 'root',
            correlationGroupStatus: 'open',
            correlationMemberCount: 4,
            correlationChildCount: 3,
            noiseReductionPercent: 75,
          }]
        }));
      }
      if (url.startsWith('/devices/options?') && method === 'GET') {
        return Promise.resolve(makeJsonResponse({ data: [] }));
      }
      return Promise.resolve(makeJsonResponse({ error: 'unexpected' }, false, 404));
    });

    render(<AlertsPage />);

    // The link opens that group, not only the page.
    expect((await screen.findByText('Alert group: 3 related · 75% noise cut')).closest('a'))
      .toHaveAttribute('href', expect.stringMatching(/^\/alerts\/correlations#group=.+/));
    expect(screen.getByRole('link', { name: 'SRV-01' })).toHaveAttribute('href', '/devices/device-1');
  });

  it('labels alert groups without linking when alert correlation is disabled', async () => {
    fetchMock.mockImplementation((input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === '/config/ml-feature-flags' && method === 'GET') {
        return Promise.resolve(makeJsonResponse(remediationFlags(true, false)));
      }
      if ((url === '/alerts' || url.startsWith('/alerts?')) && method === 'GET') {
        return Promise.resolve(makeJsonResponse({
          data: [{
            ...activeAlert,
            correlationGroupId: '6f5e4d3c-2222-4333-8444-555566667777',
            correlationRole: 'root',
            correlationGroupStatus: 'open',
            correlationMemberCount: 4,
            correlationChildCount: 3,
            noiseReductionPercent: 75,
          }]
        }));
      }
      if (url.startsWith('/devices/options?') && method === 'GET') {
        return Promise.resolve(makeJsonResponse({ data: [] }));
      }
      return Promise.resolve(makeJsonResponse({ error: `unexpected ${method} ${url}` }, false, 404));
    });

    render(<AlertsPage />);

    const disabledBadge = (await screen.findByText('Alert group unavailable: alert correlation disabled')).closest('[aria-disabled]');
    expect(disabledBadge).toHaveAttribute('aria-disabled', 'true');
    expect(screen.queryByRole('link', { name: /Alert group/i })).toBeNull();
  });

  it('renders promoted metric anomaly context in the alert list and details panel', async () => {
    fetchMock.mockImplementation((input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if ((url === '/alerts' || url.startsWith('/alerts?')) && method === 'GET') {
        return Promise.resolve(makeJsonResponse({
          data: [{
            ...activeAlert,
            context: {
              source: 'metric_anomaly',
              anomalyId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
              metricName: 'cpu.usage',
              metricType: 'gauge',
              anomalyType: 'spike',
              observedValue: 97.3,
              baselineValue: 42.1,
              confidence: 0.92,
              score: 8.4,
              modelVersion: 'rollup-v0',
            },
          }]
        }));
      }
      if (url.startsWith('/devices/options?') && method === 'GET') {
        return Promise.resolve(makeJsonResponse({ data: [] }));
      }
      if (url === `/alerts/${ALERT_ID}` && method === 'GET') {
        return Promise.resolve(makeJsonResponse({ statusHistory: [], notificationHistory: [] }));
      }
      if (url === '/config/ml-feature-flags' && method === 'GET') {
        return Promise.resolve(makeJsonResponse(remediationFlags(true)));
      }
      if (url === `/remediation-suggestions?sourceType=alert&sourceId=${ALERT_ID}&limit=5` && method === 'GET') {
        return Promise.resolve(makeJsonResponse({ data: [] }));
      }
      return Promise.resolve(makeJsonResponse({ error: `unexpected ${method} ${url}` }, false, 404));
    });

    render(<AlertsPage />);

    expect(await screen.findByText('ML anomaly: cpu.usage · spike · 92%')).toBeInTheDocument();

    fireEvent.click(screen.getByText('High CPU on SRV-01').closest('tr')!);
    const dialog = await screen.findByRole('dialog');

    expect(within(dialog).getByText('ML Anomaly Evidence')).toBeInTheDocument();
    expect(within(dialog).getByText('cpu.usage')).toBeInTheDocument();
    expect(within(dialog).getByText('spike')).toBeInTheDocument();
    expect(within(dialog).getByText('97.30')).toBeInTheDocument();
    expect(within(dialog).getByText('42.10')).toBeInTheDocument();
    expect(within(dialog).getByText('92%')).toBeInTheDocument();
    expect(within(dialog).getByRole('link', { name: /Open device anomalies/i })).toHaveAttribute(
      'href',
      '/devices/device-1#anomalies/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    );
  });
});

describe('AlertsPage — empty state distinguishes no-devices from a healthy fleet', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const emptyStateMock = (devices: unknown[]) =>
    fetchMock.mockImplementation((input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url.startsWith('/monitor-definitions/coverage')) return Promise.resolve(makeJsonResponse({ data: [{ orgId: 'org-1', watched: 'yes' }] }));
      if ((url === '/alerts' || url.startsWith('/alerts?')) && method === 'GET') {
        return Promise.resolve(makeJsonResponse({ data: [] }));
      }
      if (url.startsWith('/devices/options?') && method === 'GET') {
        return Promise.resolve(makeJsonResponse({ data: devices, page: { nextCursor: null, returned: devices.length, total: devices.length, hasMore: false, observedAt: '2026-08-24T00:00:00.000Z' } }));
      }
      return Promise.resolve(makeJsonResponse({ error: `unexpected ${method} ${url}` }, false, 404));
    });

  it('shows an install-your-first-device prompt (not "fleet is healthy") when there are zero devices', async () => {
    emptyStateMock([]);
    render(<AlertsPage />);

    // With no devices enrolled, "all clear / your fleet is healthy" would be a
    // false health signal — the page must instead point at enrollment.
    expect(await screen.findByText('No devices reporting yet')).toBeInTheDocument();
    const installLink = screen.getByRole('link', { name: /Install your first device/i });
    expect(installLink).toHaveAttribute('href', '/devices#add-device');
    expect(screen.queryByText('No active alerts. Your fleet is healthy.')).not.toBeInTheDocument();
  });

  it('shows the healthy "all clear" state when at least one device is reporting but no alerts exist', async () => {
    emptyStateMock([{ id: 'device-1', hostname: 'SRV-01' }]);
    render(<AlertsPage />);

    expect(await screen.findByText('No active alerts. Your fleet is healthy.')).toBeInTheDocument();
    expect(screen.queryByText('No devices reporting yet')).not.toBeInTheDocument();
  });

  it('makes NO health claim while the devices request is still pending, then resolves to no-devices', async () => {
    const devicesDeferred = deferred<Response>();
    fetchMock.mockImplementation((input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if ((url === '/alerts' || url.startsWith('/alerts?')) && method === 'GET') {
        return Promise.resolve(makeJsonResponse({ data: [] }));
      }
      if (url.startsWith('/devices/options?') && method === 'GET') {
        return devicesDeferred.promise; // stays pending
      }
      return Promise.resolve(makeJsonResponse({ error: `unexpected ${method} ${url}` }, false, 404));
    });

    render(<AlertsPage />);

    // Alerts have resolved empty, but devices are still in flight. The neutral
    // device-status spinner must be showing (targeted by test id so it can't be
    // confused with the initial "Loading alerts" spinner), and neither the
    // "no devices" prompt nor the false "fleet is healthy" claim may appear.
    expect(await screen.findByTestId('alerts-device-status-loading')).toBeInTheDocument();
    expect(screen.queryByText('No devices reporting yet')).not.toBeInTheDocument();
    expect(screen.queryByText('No active alerts. Your fleet is healthy.')).not.toBeInTheDocument();

    // Devices come back empty -> now the enrollment prompt is correct.
    devicesDeferred.resolve(makeJsonResponse({ data: [], page: { nextCursor: null, returned: 0, total: 0, hasMore: false, observedAt: '2026-08-24T00:00:00.000Z' } }));
    expect(await screen.findByText('No devices reporting yet')).toBeInTheDocument();
  });

  it('shows a neutral "device status unavailable" state (never a health claim) when the devices request fails', async () => {
    fetchMock.mockImplementation((input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if ((url === '/alerts' || url.startsWith('/alerts?')) && method === 'GET') {
        return Promise.resolve(makeJsonResponse({ data: [] }));
      }
      if (url.startsWith('/devices/options?') && method === 'GET') {
        return Promise.resolve(makeJsonResponse({ error: 'boom' }, false, 500));
      }
      return Promise.resolve(makeJsonResponse({ error: `unexpected ${method} ${url}` }, false, 404));
    });

    render(<AlertsPage />);

    // A failed devices fetch means we can prove neither "no devices" NOR
    // "fleet is healthy" — the page must state only the fact it has (no active
    // alerts) and flag the unknown device status.
    expect(await screen.findByText("We couldn't load your device status. Refresh to try again.")).toBeInTheDocument();
    expect(screen.queryByText('No devices reporting yet')).not.toBeInTheDocument();
    expect(screen.queryByText('No active alerts. Your fleet is healthy.')).not.toBeInTheDocument();
  });

  it('drops a superseded devices response even on switch-back to the same org (A->B->A, the ABA case)', async () => {
    // The hard case a value/org-id guard cannot catch: a slow FIRST org-A
    // request resolving AFTER a newer org-A request. Only a monotonic per-fetch
    // token distinguishes them, so the stale one must be dropped.
    const staleA1 = deferred<Response>();
    let devicesCall = 0;
    fetchMock.mockImplementation((input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url.startsWith('/monitor-definitions/coverage')) return Promise.resolve(makeJsonResponse({ data: [{ orgId: 'org-1', watched: 'yes' }] }));
      if ((url === '/alerts' || url.startsWith('/alerts?')) && method === 'GET') {
        return Promise.resolve(makeJsonResponse({ data: [] }));
      }
      if (url.startsWith('/devices/options?') && method === 'GET') {
        devicesCall += 1;
        if (devicesCall === 1) return staleA1.promise;                              // A1: slow, resolves last
        if (devicesCall === 2) return Promise.resolve(makeJsonResponse({ data: [], page: { nextCursor: null, returned: 0, total: 0, hasMore: false, observedAt: '2026-08-24T00:00:00.000Z' } })); // B: empty
        return Promise.resolve(makeJsonResponse({ data: [{ id: 'a-1', hostname: 'A-SRV', displayName: null, osType: 'windows', status: 'online', siteId: null, siteName: null }], page: { nextCursor: null, returned: 1, total: 1, hasMore: false, observedAt: '2026-08-24T00:00:00.000Z' } })); // A2: has a device
      }
      return Promise.resolve(makeJsonResponse({ error: `unexpected ${method} ${url}` }, false, 404));
    });

    mockCurrentOrgId = 'org-A';
    const { rerender } = render(<AlertsPage />);
    expect(await screen.findByTestId('alerts-device-status-loading')).toBeInTheDocument(); // A1 pending

    mockCurrentOrgId = 'org-B';
    rerender(<AlertsPage />);
    expect(await screen.findByText('No devices reporting yet')).toBeInTheDocument(); // B empty

    mockCurrentOrgId = 'org-A';
    rerender(<AlertsPage />);
    // A2 has a device -> healthy is the correct, current state.
    expect(await screen.findByText('No active alerts. Your fleet is healthy.')).toBeInTheDocument();

    // A1 (the original, superseded request) now resolves carrying ZERO devices.
    // Its org id still matches ('org-A'), so a value guard would wrongly commit
    // it and flip the page to "No devices reporting yet". The generation token
    // must drop it, leaving A2's healthy state intact.
    await act(async () => {
      staleA1.resolve(makeJsonResponse({ data: [] }));
      await Promise.resolve();
    });
    expect(screen.getByText('No active alerts. Your fleet is healthy.')).toBeInTheDocument();
    expect(screen.queryByText('No devices reporting yet')).not.toBeInTheDocument();
  });
});

describe('AlertsPage — suppress duration picker', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const listOnlyMock = (suppressResponse: () => Promise<Response>) =>
    fetchMock.mockImplementation((input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if ((url === '/alerts' || url.startsWith('/alerts?')) && method === 'GET') {
        return Promise.resolve(makeJsonResponse({ data: [activeAlert] }));
      }
      if (url.startsWith('/devices/options?') && method === 'GET') {
        return Promise.resolve(makeJsonResponse({ data: [] }));
      }
      if (url === `/alerts/${ALERT_ID}/suppress` && method === 'POST') {
        return suppressResponse();
      }
      return Promise.resolve(makeJsonResponse({ error: `unexpected ${method} ${url}` }, false, 404));
    });

  it('opens the duration picker instead of firing a blind POST (the original bug)', async () => {
    listOnlyMock(() => Promise.resolve(makeJsonResponse({ id: ALERT_ID, status: 'suppressed' })));

    render(<AlertsPage />);
    fireEvent.click(await menuEntry('Suppress'));

    // The dialog is shown and NO suppress request has been sent yet.
    expect(await screen.findByTestId('suppress-confirm')).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalledWith(
      `/alerts/${ALERT_ID}/suppress`,
      expect.anything(),
    );
  });

  it('sends the default 24h "until" timestamp in the body when confirmed', async () => {
    listOnlyMock(() => Promise.resolve(makeJsonResponse({ id: ALERT_ID, status: 'suppressed' })));

    render(<AlertsPage />);
    fireEvent.click(await menuEntry('Suppress'));
    const before = Date.now();
    fireEvent.click(await screen.findByTestId('suppress-confirm'));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        `/alerts/${ALERT_ID}/suppress`,
        expect.objectContaining({ method: 'POST', body: expect.any(String) }),
      );
    });

    const call = fetchMock.mock.calls.find(([url]) => url === `/alerts/${ALERT_ID}/suppress`)!;
    const body = JSON.parse((call[1] as RequestInit).body as string);
    expect(typeof body.until).toBe('string');
    // Default preset is 24h — guard the value, not just "in the future", so a
    // regression to a different default is caught.
    const untilMs = new Date(body.until).getTime();
    expect(untilMs).toBeGreaterThanOrEqual(before + 24 * 60 * 60 * 1000 - 2000);
    expect(untilMs).toBeLessThanOrEqual(Date.now() + 24 * 60 * 60 * 1000 + 2000);
  });

  it('sends no "until" in the body when Forever is chosen', async () => {
    listOnlyMock(() => Promise.resolve(makeJsonResponse({ id: ALERT_ID, status: 'suppressed' })));

    render(<AlertsPage />);
    fireEvent.click(await menuEntry('Suppress'));
    fireEvent.click(await screen.findByTestId('suppress-duration-forever'));
    fireEvent.click(await screen.findByTestId('suppress-confirm'));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        `/alerts/${ALERT_ID}/suppress`,
        expect.objectContaining({ method: 'POST', body: expect.any(String) }),
      );
    });

    const call = fetchMock.mock.calls.find(([url]) => url === `/alerts/${ALERT_ID}/suppress`)!;
    const body = JSON.parse((call[1] as RequestInit).body as string);
    // Forever == no deadline: the body carries no `until` key at all.
    expect(body).not.toHaveProperty('until');
  });

  it('leaves the row as it was and surfaces the server error when suppression fails', async () => {
    listOnlyMock(() => Promise.resolve(makeJsonResponse({ error: 'Cannot suppress a resolved alert' }, false, 400)));

    render(<AlertsPage />);
    fireEvent.click(await menuEntry('Suppress'));
    fireEvent.click(await screen.findByTestId('suppress-confirm'));

    // The server's specific reason is shown, not a generic message.
    await waitFor(() => {
      expect(showToast).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'error', message: 'Cannot suppress a resolved alert' }),
      );
    });
    // The new status was never shown: the row still offers Suppress.
    expect(await menuEntry('Suppress')).toBeInTheDocument();
  });

  it('Undo on the suppress toast lifts the mute server-side (#8966)', async () => {
    listOnlyMock(() => Promise.resolve(makeJsonResponse({ id: ALERT_ID, status: 'suppressed' })));
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((input, init) => {
      if (String(input) === `/alerts/${ALERT_ID}/unsuppress` && init?.method === 'POST') {
        return Promise.resolve(makeJsonResponse({ id: ALERT_ID, status: 'active' }));
      }
      return base(input, init);
    });

    render(<AlertsPage />);
    fireEvent.click(await menuEntry('Suppress'));
    fireEvent.click(await screen.findByTestId('suppress-confirm'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'undo' })));

    const undoToast = showToast.mock.calls.map(([a]) => a).find((a) => a.type === 'undo');
    undoToast.onUndo();

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        `/alerts/${ALERT_ID}/unsuppress`,
        expect.objectContaining({ method: 'POST' }),
      );
    });
    // The row is restored locally too.
    expect(await menuEntry('Suppress')).toBeInTheDocument();
  });

  it('surfaces the server error when the Undo is rejected', async () => {
    listOnlyMock(() => Promise.resolve(makeJsonResponse({ id: ALERT_ID, status: 'suppressed' })));
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((input, init) => {
      if (String(input) === `/alerts/${ALERT_ID}/unsuppress` && init?.method === 'POST') {
        return Promise.resolve(makeJsonResponse({ error: 'Alert is no longer suppressed' }, false, 409));
      }
      return base(input, init);
    });

    render(<AlertsPage />);
    fireEvent.click(await menuEntry('Suppress'));
    fireEvent.click(await screen.findByTestId('suppress-confirm'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'undo' })));

    showToast.mock.calls.map(([a]) => a).find((a) => a.type === 'undo').onUndo();

    await waitFor(() => {
      expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    });
  });

  it('hides the Suppress button on resolved alerts (the suppress endpoint rejects them)', async () => {
    const resolvedAlert = { ...activeAlert, status: 'resolved' };
    fetchMock.mockImplementation((input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if ((url === '/alerts' || url.startsWith('/alerts?')) && method === 'GET') {
        return Promise.resolve(makeJsonResponse({ data: [resolvedAlert] }));
      }
      if (url.startsWith('/devices/options?') && method === 'GET') {
        return Promise.resolve(makeJsonResponse({ data: [] }));
      }
      return Promise.resolve(makeJsonResponse({ error: `unexpected ${method} ${url}` }, false, 404));
    });

    render(<AlertsPage />);
    // The row renders...
    expect(await screen.findByText('High CPU on SRV-01')).toBeInTheDocument();
    // ...but with no Suppress action, since the backend returns
    // "Cannot suppress a resolved alert" for resolved alerts.
    fireEvent.click(screen.getByTestId(`alert-menu-${ALERT_ID}`));
    expect(screen.queryByRole('menuitem', { name: 'Suppress' })).toBeNull();
  });
});

describe('AlertsPage — bulk suppress', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const bulkMock = () =>
    fetchMock.mockImplementation((input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if ((url === '/alerts' || url.startsWith('/alerts?')) && method === 'GET') {
        return Promise.resolve(makeJsonResponse({ data: [activeAlert] }));
      }
      if (url.startsWith('/devices/options?') && method === 'GET') {
        return Promise.resolve(makeJsonResponse({ data: [] }));
      }
      if (url === '/alerts/bulk' && method === 'POST') {
        return Promise.resolve(makeJsonResponse({ updated: 1, skipped: 0, failed: 0 }));
      }
      return Promise.resolve(makeJsonResponse({ error: `unexpected ${method} ${url}` }, false, 404));
    });

  it('opens the duration picker and POSTs /alerts/bulk with action:suppress + until on confirm', async () => {
    bulkMock();
    render(<AlertsPage />);

    // Select the alert, open the bulk menu, choose Suppress.
    fireEvent.click(await screen.findByRole('checkbox', { name: /Select High CPU on SRV-01/i }));
    fireEvent.click(screen.getByRole('button', { name: /Bulk Actions/i }));
    fireEvent.click(screen.getByRole('menuitem', { name: /Suppress/i }));

    // The duration picker opens; no bulk POST has fired yet.
    expect(await screen.findByTestId('suppress-confirm')).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalledWith('/alerts/bulk', expect.anything());

    const before = Date.now();
    fireEvent.click(screen.getByTestId('suppress-confirm'));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/alerts/bulk',
        expect.objectContaining({ method: 'POST', body: expect.any(String) }),
      );
    });

    const call = fetchMock.mock.calls.find(([url]) => url === '/alerts/bulk')!;
    const body = JSON.parse((call[1] as RequestInit).body as string);
    expect(body.action).toBe('suppress');
    expect(body.alertIds).toEqual([ALERT_ID]);
    const untilMs = new Date(body.until).getTime();
    expect(untilMs).toBeGreaterThanOrEqual(before + 24 * 60 * 60 * 1000 - 2000);
    expect(untilMs).toBeLessThanOrEqual(Date.now() + 24 * 60 * 60 * 1000 + 2000);

    // Past-tense success copy ("suppressed", not "suppressd").
    await waitFor(() => {
      expect(showToast).toHaveBeenCalledWith(
        expect.objectContaining({ message: '1 alert suppressed' }),
      );
    });
  });

  it('sends no "until" in the /alerts/bulk body when Forever is chosen', async () => {
    bulkMock();
    render(<AlertsPage />);

    // Select the alert, open the bulk menu, choose Suppress.
    fireEvent.click(await screen.findByRole('checkbox', { name: /Select High CPU on SRV-01/i }));
    fireEvent.click(screen.getByRole('button', { name: /Bulk Actions/i }));
    fireEvent.click(screen.getByRole('menuitem', { name: /Suppress/i }));

    expect(await screen.findByTestId('suppress-confirm')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('suppress-duration-forever'));
    fireEvent.click(screen.getByTestId('suppress-confirm'));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/alerts/bulk',
        expect.objectContaining({ method: 'POST', body: expect.any(String) }),
      );
    });

    const call = fetchMock.mock.calls.find(([url]) => url === '/alerts/bulk')!;
    const body = JSON.parse((call[1] as RequestInit).body as string);
    expect(body.action).toBe('suppress');
    // Forever == no deadline: the body carries no `until` key at all.
    expect(body).not.toHaveProperty('until');
  });

  it('warns (not success) when the bulk suppress changes nothing (all skipped)', async () => {
    fetchMock.mockImplementation((input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if ((url === '/alerts' || url.startsWith('/alerts?')) && method === 'GET') {
        return Promise.resolve(makeJsonResponse({ data: [activeAlert] }));
      }
      if (url.startsWith('/devices/options?') && method === 'GET') {
        return Promise.resolve(makeJsonResponse({ data: [] }));
      }
      if (url === '/alerts/bulk' && method === 'POST') {
        // Server processed the request but nothing changed (e.g. every selected
        // alert was already resolved, so suppress skipped them all).
        return Promise.resolve(makeJsonResponse({ updated: 0, skipped: 1, failed: 0 }));
      }
      return Promise.resolve(makeJsonResponse({ error: `unexpected ${method} ${url}` }, false, 404));
    });
    render(<AlertsPage />);

    fireEvent.click(await screen.findByRole('checkbox', { name: /Select High CPU on SRV-01/i }));
    fireEvent.click(screen.getByRole('button', { name: /Bulk Actions/i }));
    fireEvent.click(screen.getByRole('menuitem', { name: /Suppress/i }));
    fireEvent.click(await screen.findByTestId('suppress-confirm'));

    // A truthful warning, NOT a green "1 suppressed".
    await waitFor(() => {
      expect(showToast).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'warning', message: 'No alerts suppressed', detail: '1 skipped' }),
      );
    });
    expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
  });
});

describe('AlertsPage — dismiss', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const resolvedAlert = { ...activeAlert, status: 'resolved' };

  const dismissMock = (rows: unknown[]) =>
    fetchMock.mockImplementation((input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url.startsWith('/alerts?') && method === 'GET') {
        // Like the API: no status param hides dismissed; a status param
        // selects exactly that status (#12324 moved this filter server-side).
        const status = new URLSearchParams(url.split('?')[1]).get('status');
        const data = (rows as Array<{ status: string }>).filter((r) => (status ? r.status === status : r.status !== 'dismissed'));
        return Promise.resolve(makeJsonResponse({ data, pagination: { page: 1, limit: 25, total: data.length } }));
      }
      if (url === '/alerts/summary' && method === 'GET') {
        // `total` counts every status, dismissed included.
        return Promise.resolve(makeJsonResponse({ openBySeverity: { critical: 0, high: 0, medium: 0, low: 0, info: 0 }, total: rows.length }));
      }
      if (url.startsWith('/devices/options?') && method === 'GET') {
        return Promise.resolve(makeJsonResponse({ data: [] }));
      }
      if (url === `/alerts/${ALERT_ID}/dismiss` && method === 'POST') {
        return Promise.resolve(makeJsonResponse({ updated: 1, skipped: 0, failed: 0 }));
      }
      return Promise.resolve(makeJsonResponse({ error: `unexpected ${method} ${url}` }, false, 404));
    });

  it('offers Dismiss on a RESOLVED alert (which has no other row actions)', async () => {
    dismissMock([resolvedAlert]);
    render(<AlertsPage />);

    // Resolved alerts have no Ack/Resolve/Suppress, but Dismiss must still be there —
    // this is the exact dead-end the feature exists to fix.
    expect(await menuEntry('Dismiss')).toBeInTheDocument();
    expect(screen.getAllByRole('menuitem')).toHaveLength(1);
    expect(screen.queryByRole('button', { name: /Resolve: High CPU on SRV-01/i })).not.toBeInTheDocument();
  });

  it('asks before a SINGLE dismiss (unlike ack/resolve) and POSTs to the single dismiss route', async () => {
    dismissMock([resolvedAlert]);
    render(<AlertsPage />);

    fireEvent.click(await menuEntry('Dismiss'));

    // A single dismiss must still confirm (permanent, no un-dismiss) — the
    // question names the alert and no POST has fired yet.
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('High CPU on SRV-01');
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);

    fireEvent.click(screen.getByTestId('alert-dismiss-confirm'));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(`/alerts/${ALERT_ID}/dismiss`, expect.objectContaining({ method: 'POST' }));
    });
    await waitFor(() => {
      expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ message: '“High CPU on SRV-01” dismissed' }));
    });
  });

  it('hides a dismissed alert from the default view, and shows it without a Dismiss button under the Dismissed filter', async () => {
    dismissMock([{ ...activeAlert, status: 'dismissed' }]);
    render(<AlertsPage />);

    // Default "All Status" view excludes dismissed alerts entirely — but the
    // scope still holds one (summary total), so the list and its filters stay
    // on screen rather than an "All clear" with no way to reach Dismissed.
    expect(await screen.findByText('No alerts match your filters.')).toBeInTheDocument();
    expect(screen.queryByText('High CPU on SRV-01')).not.toBeInTheDocument();

    // Select the Dismissed filter: the row now shows, but with no Dismiss action
    // (it's already dismissed — terminal).
    openHash('status=dismissed');

    expect(await screen.findByText('High CPU on SRV-01')).toBeInTheDocument();
    expect(screen.queryByTestId(`alert-menu-${ALERT_ID}`)).toBeNull();
  });
});


// #12324: the device filter is applied by GET /alerts (`deviceFilter`), not by
// resolving ids through /filters/preview and filtering the loaded page.
describe('AlertsPage complete device filter scope (RMM-QA-153)', () => {
  it.each([403, 422, 503])('blocks captured bulk dismiss on %s, hides the previous rows and offers Retry only where it can help', async status => {
    vi.clearAllMocks();
    let filtered = 0;
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.startsWith('/alerts?') && (!init?.method || init.method === 'GET')) {
        if (!new URLSearchParams(url.split('?')[1]).get('deviceFilter')) {
          return makeJsonResponse({ data: [activeAlert, { ...activeAlert, id: 'no-device', deviceId: null, title: 'Organization alert' }], pagination: { page: 1, limit: 25, total: 2 } });
        }
        filtered++;
        // The server applies the filter: only the matching device's alert.
        return filtered === 1 ? makeJsonResponse({}, false, status)
          : makeJsonResponse({ data: [activeAlert], pagination: { page: 1, limit: 25, total: 1 } });
      }
      if (url === '/filters/preview') throw new Error('the page no longer resolves the device filter itself');
      return makeJsonResponse({ data: [] });
    });
    render(<AlertsPage />);
    await screen.findByText(activeAlert.title);
    fireEvent.click(screen.getAllByRole('checkbox')[0]!);
    fireEvent.click(screen.getByRole('button', { name: /bulk actions/i }));
    fireEvent.click(screen.getByRole('menuitem', { name: /dismiss/i }));
    expect(screen.getByTestId('bulk-confirm')).toBeInTheDocument();
    applyDeviceFilter();
    expect(screen.queryByTestId('bulk-confirm')).not.toBeInTheDocument();
    await screen.findByTestId('alert-device-filter-error');
    expect(screen.queryByText(activeAlert.title)).not.toBeInTheDocument();
    expect(screen.queryByText('Organization alert')).not.toBeInTheDocument();
    // No list, so nothing to select or act on.
    expect(screen.queryAllByRole('checkbox')).toEqual([]);
    expect(screen.queryByRole('button', { name: /bulk actions/i })).toBeNull();
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/alerts/bulk'))).toBe(false);
    if (status !== 503) {
      // A refusal, and a filter the server cannot take, would answer the same again.
      expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
      return;
    }
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await screen.findByText(activeAlert.title);
    expect(screen.queryByText('Organization alert')).not.toBeInTheDocument();
    expect(filtered).toBe(2);
  });

  it('a 401 on the filtered list hands off to the login redirect', async () => {
    vi.clearAllMocks();
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith('/alerts?')) {
        return new URLSearchParams(url.split('?')[1]).get('deviceFilter')
          ? makeJsonResponse({}, false, 401)
          : makeJsonResponse({ data: [activeAlert], pagination: { page: 1, limit: 25, total: 1 } });
      }
      return makeJsonResponse({ data: [] });
    });
    render(<AlertsPage />);
    await screen.findByText(activeAlert.title);
    applyDeviceFilter();
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/login', { replace: true }));
  });
});

describe('AlertsPage — mount fetch is not duplicated (sweep A3)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const listMock = () =>
    fetchMock.mockImplementation((input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url.startsWith('/alerts') && method === 'GET') {
        return Promise.resolve(makeJsonResponse({ data: [] }));
      }
      if (url.startsWith('/devices/options?') && method === 'GET') {
        return Promise.resolve(makeJsonResponse({ data: [], page: { nextCursor: null, returned: 0, total: 0, hasMore: false, observedAt: '2026-08-24T00:00:00.000Z' } }));
      }
      return Promise.resolve(makeJsonResponse({ data: [] }));
    });

  it('fetches /alerts exactly once when the org scope is already resolved', async () => {
    listMock();
    render(<AlertsPage />);

    await waitFor(() =>
      expect(fetchMock.mock.calls.filter(([url]) => String(url).startsWith('/alerts?')).length).toBeGreaterThan(0)
    );
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(fetchMock.mock.calls.filter(([url]) => String(url).startsWith('/alerts?')).length).toBe(1);
  });

  it('waits out the org-scope-resolving window instead of firing an unscoped fetch that gets superseded', async () => {
    listMock();
    // Unresolved: no concrete org, not explicit fleet view, org list not yet
    // loaded — the sub-second window before OrgSwitcher's fetch lands (#4147).
    mockCurrentOrgId = null;
    mockOrganizationsLoaded = false;
    const { rerender } = render(<AlertsPage />);

    await new Promise(resolve => setTimeout(resolve, 20));
    expect(fetchMock.mock.calls.filter(([url]) => String(url).startsWith('/alerts?')).length).toBe(0);

    // Org scope resolves (mirrors OrgSwitcher's fetchOrganizations landing).
    mockCurrentOrgId = 'org-1';
    mockOrganizationsLoaded = true;
    rerender(<AlertsPage />);

    await waitFor(() =>
      expect(fetchMock.mock.calls.filter(([url]) => String(url).startsWith('/alerts?')).length).toBe(1)
    );
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(fetchMock.mock.calls.filter(([url]) => String(url).startsWith('/alerts?')).length).toBe(1);
  });
});

// #7215: write actions are now gated on the caller's permissions. These suites
// exercise the actions themselves, so grant everything; the role-aware
// behaviour is covered in the *.permissions.test.tsx suites.
vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: () => true }),
  hasPermission: () => true,
}));
