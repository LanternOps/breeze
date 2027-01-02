import '@/lib/i18n';

import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

import NetworkDeviceDetailPage from './NetworkDeviceDetailPage';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('@/lib/authScope', () => ({
  useJwtClaims: () => ({ status: 'resolved', claims: { scope: 'partner', orgId: null, partnerId: null } }),
  getJwtClaims: () => ({ scope: 'partner', orgId: null, partnerId: null }),
}));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (select: (state: unknown) => unknown) => select({ user: { permissions: [{ resource: '*', action: '*' }] } }),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ permissions: [{ resource: '*', action: '*' }], can: () => true }), hasPermission: () => true }));

const fetchWithAuthMock = vi.mocked(fetchWithAuth);

const makeJsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({ ok, status, statusText: ok ? 'OK' : 'ERROR', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const ASSET_ID = '11111111-1111-1111-1111-111111111111';

const baseAsset = {
  id: ASSET_ID,
  orgId: 'org-1',
  siteId: 'site-1',
  siteName: 'HQ',
  siteTimezone: 'UTC',
  assetType: 'switch',
  approvalStatus: 'approved',
  isOnline: true,
  hostname: 'core-switch-01',
  label: 'Main Switch',
  ipAddress: '10.0.0.2',
  macAddress: 'aa:bb:cc:dd:ee:ff',
  manufacturer: 'Cisco',
  model: null,
  openPorts: [{ port: 22, service: 'ssh' }],
  osFingerprint: null,
  snmpData: {},
  responseTimeMs: 2.4,
  linkedDeviceId: null,
  snmpMonitoringEnabled: false,
  networkMonitoringEnabled: false,
  discoveryMethods: ['arp'],
  profileName: 'HQ LAN',
  tags: [],
  firstSeenAt: '2026-05-01T10:00:00.000Z',
  lastSeenAt: '2026-09-16T10:00:00.000Z',
  reachability: {
    state: 'responding',
    source: 'snmp',
    observedAt: new Date(Date.now() - 120_000).toISOString(),
    lastKnown: null,
    detail: { snmp: { state: 'ok', observedAt: new Date(Date.now() - 120_000).toISOString(), consecutiveFailures: 0 } },
  },
};

// OverflowTabs measures button widths via offsetWidth, which jsdom reports as 0
// against a clientWidth of 0 — that collapses to "fits 1 tab", so with two tabs
// "Monitoring" is ALWAYS inside the "More" dropdown here. That is exactly the
// case the aria-labelledby fix below exists for.
function openMonitoringTab() {
  fireEvent.click(screen.getByText('More'));
  fireEvent.click(screen.getByTestId('network-detail-tab-monitoring'));
}

async function renderLoaded(assetOverrides: Record<string, unknown> = {}) {
  fetchWithAuthMock.mockImplementation((url: string) => {
    if (url.endsWith('/placement')) {
      return Promise.resolve(makeJsonResponse({
        subject: { kind: 'asset', id: ASSET_ID },
        authority: { kind: 'asset', id: ASSET_ID, linked: false },
        placement: null,
      }));
    }
    if (url === `/discovery/assets/${ASSET_ID}`) {
      return Promise.resolve(makeJsonResponse({ data: { ...baseAsset, ...assetOverrides } }));
    }
    if (url === `/monitoring/assets/${ASSET_ID}`) {
      return Promise.resolve(makeJsonResponse({ collection: {
        templateId: 'tpl-1', lastPolledAt: new Date(Date.now() - 120_000).toISOString(), pollingInterval: 300,
        status: 'ok', consecutiveFailures: 0, oids: [],
      }, snmpDevice: { lastError: null, lastErrorAt: null } }));
    }
    return Promise.resolve(makeJsonResponse({ data: [] }));
  });
  render(<NetworkDeviceDetailPage assetId={ASSET_ID} />);
  await screen.findByTestId('network-device-detail');
}

describe('NetworkDeviceDetailPage accessibility', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.location.hash = '';
  });
  afterEach(() => {
    window.location.hash = '';
  });

  it('labels the overview tabpanel by its own tab button, not a duplicate aria-label', async () => {
    await renderLoaded();
    const panel = screen.getByTestId('network-detail-overview').closest('[role="tabpanel"]')!;
    const labelledBy = panel.getAttribute('aria-labelledby');
    expect(labelledBy).toBeTruthy();
    expect(document.getElementById(labelledBy!)).not.toBeNull();
    // The panel should use its tab as the single source of its accessible name.
    expect(panel).not.toHaveAttribute('aria-label');
  });

  it('keeps aria-labelledby resolvable for a tab that overflowed into "More"', async () => {
    await renderLoaded();
    openMonitoringTab();
    const panel = (await screen.findByTestId('network-detail-monitoring')).closest('[role="tabpanel"]')!;
    const labelledBy = panel.getAttribute('aria-labelledby');
    expect(labelledBy).toBeTruthy();
    expect(document.getElementById(labelledBy!)).not.toBeNull();
  });

  it('moves focus to the ports section when the Open ports stat is used', async () => {
    await renderLoaded();
    await userEvent.click(screen.getByTestId('network-detail-stat-ports'));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('network-detail-ports')));
  });

  it('moves focus to the Monitoring panel when View OIDs is used', async () => {
    await renderLoaded();
    await userEvent.click(await screen.findByTestId('network-detail-view-oids'));
    const panel = (await screen.findByTestId('network-detail-monitoring')).closest('[role="tabpanel"]')!;
    await waitFor(() => expect(document.activeElement).toBe(panel));
  });

  /** The shared mark hides its dash and says the reason beside it; older ones label the dash. */
  const expectWordsFor = (dash: HTMLElement) => {
    if (dash.getAttribute('aria-hidden') === 'true') {
      expect(dash.nextElementSibling?.textContent).toMatch(/^Not (reported|applicable)/);
    } else {
      expect(dash.closest('[aria-label]')).not.toBeNull();
    }
  };

  it('puts words to hear beside every em-dash placeholder', async () => {
    await renderLoaded({ model: null, osFingerprint: null, macAddress: null });
    for (const dash of screen.getAllByText('—')) {
      expectWordsFor(dash);
    }
  });

  it('puts words to hear beside missing timestamps and empty SNMP values', async () => {
    await renderLoaded({ firstSeenAt: null, snmpData: { sysName: '' } });
    for (const dash of screen.getAllByText('—')) {
      expectWordsFor(dash);
    }
    openMonitoringTab();
    expect(screen.getByRole('tabpanel', { name: 'Monitoring' })).toBeTruthy();
  });

  it('keeps the live region for outcomes a single polite announcer', async () => {
    await renderLoaded();
    const live = screen.getByTestId('network-detail-live');
    expect(live).toHaveAttribute('aria-live', 'polite');
    expect(live).toHaveAttribute('aria-atomic', 'true');
    // The record header has one of its own, which reads out a changed status only.
    expect(document.querySelectorAll('[aria-live="polite"]:not([data-status-change])')).toHaveLength(1);
  });
});
