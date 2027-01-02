import { topologyGraphFixture, topologySettingsFixture, SITE, NODE, ASSET } from '../topology/topologyFixtures';
/**
 * #4229 — hash links inside the device detail page must switch tabs on click,
 * not only after a page refresh.
 *
 * These tests run with `installAstroClientRouterStandIn()`, without which a
 * plain jsdom click follows the browser default and passes even against the
 * broken code. See `components/shared/HashLink.tsx` for the mechanism.
 */
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import DeviceDetails from './DeviceDetails';
import type { Device } from './deviceTypes';
import {
  installAstroClientRouterStandIn,
  type ClientRouterStandIn,
} from '../../__tests__/astroClientRouterStandIn';

vi.mock('../topology/TopologyCanvas', () => ({ default: () => <div data-testid="topology-canvas" /> }));

const fetchWithAuthMock = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../stores/auth')>();
  return { ...actual, fetchWithAuth: fetchWithAuthMock };
});
// A person who may change the device; what a reader sees is in the *.readers.test.tsx files.
vi.mock('@/lib/permissions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/permissions')>()),
  usePermissions: () => ({ permissions: [{ resource: '*', action: '*' }], can: () => true }),
}));

const useExtensionSlotDescriptorsMock = vi.hoisted(() => vi.fn());
vi.mock('../extensions/ExtensionSlotHost', () => ({
  useExtensionSlotDescriptors: (...a: unknown[]) => useExtensionSlotDescriptorsMock(...a),
  default: () => <div data-testid="extension-slot-host-stub" />,
}));

// The two tab panels these links target are stubbed: the assertion is that the
// tab *switched*, not what each panel renders (covered by their own suites).
vi.mock('./DeviceEventLogViewer', () => ({
  default: ({ deviceId }: { deviceId: string }) => (
    <div data-testid="event-log-viewer-stub" data-device-id={deviceId} />
  ),
}));
vi.mock('./DeviceAlertHistory', () => ({
  default: ({ deviceId }: { deviceId: string }) => (
    <div data-testid="alert-history-stub" data-device-id={deviceId} />
  ),
}));

const device: Device = {
  id: 'device-1',
  hostname: 'edge-01',
  os: 'windows',
  osVersion: '11',
  status: 'online',
  cpuPercent: 12,
  ramPercent: 34,
  uptimeSeconds: 3600,
  lastSeen: '2026-02-09T10:00:00.000Z',
  orgId: 'org-1',
  orgName: 'Org One',
  siteId: 'site-1',
  siteName: 'HQ',
  agentVersion: '1.0.0',
  pendingReboot: false,
  displayName: 'Edge 01',
} as Device;

const jsonResponse = (payload: unknown): Response =>
  ({
    ok: true,
    status: 200,
    statusText: 'OK',
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as Response;

const notFound = (): Response =>
  ({
    ok: false,
    status: 404,
    statusText: 'NOT FOUND',
    json: vi.fn().mockResolvedValue({}),
  }) as unknown as Response;

let router: ClientRouterStandIn;

beforeEach(() => {
  window.location.hash = '';
  useExtensionSlotDescriptorsMock.mockReturnValue([]);
  // Every panel on the Overview tab loads independently; only the activity
  // feed's two calls need real payloads for the links under test to render.
  fetchWithAuthMock.mockImplementation((url: string) => {
    const href = String(url);
    if (href.includes('/events')) {
      return Promise.resolve(
        jsonResponse({
          data: [
            {
              id: 'e1',
              action: 'device.reboot',
              message: 'Reboot requested',
              result: 'success',
              timestamp: '2026-02-09T09:00:00.000Z',
              actor: { type: 'user', name: 'Jane Doe' },
            },
          ],
          pagination: { page: 1, limit: 10, total: null },
        }),
      );
    }
    if (href.endsWith('/tab-counts')) {
      return Promise.resolve(jsonResponse({ data: { alerts: 2, tickets: 3 } }));
    }
    return Promise.resolve(notFound());
  });
  router = installAstroClientRouterStandIn();
});

afterEach(() => {
  router.uninstall();
  window.location.hash = '';
});

describe('DeviceDetails hash-link navigation (#4229)', () => {
  it('opens #topology and resolves the managed device without creating an asset', async () => {
    window.location.hash = '#topology';
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    fetchWithAuthMock.mockImplementation(async (url: string) => {
      if (url.endsWith('/settings')) return jsonResponse(topologySettingsFixture());
      if (url.includes('/nodes?')) return jsonResponse({ siteId: SITE, graphRevision: '1', total: 1, nodes: topologyGraphFixture().nodes, cursor: null });
      if (url.includes('/graph?')) return jsonResponse(topologyGraphFixture());
      return notFound();
    });
    const { unmount } = render(<DeviceDetails device={{ ...device, id: ASSET, siteId: SITE }} />);
    expect(await screen.findByTestId('topology-explorer')).toBeVisible();
    expect(await screen.findByTestId('topology-health-internet')).toHaveTextContent('Not measured');
    expect(fetchWithAuthMock.mock.calls.some(([url]) => String(url).includes(`deviceId=${ASSET}`))).toBe(true);
    expect(fetchWithAuthMock.mock.calls.some(([url]) => String(url).includes(`focusNodeId=${NODE}`))).toBe(true);
    expect(fetchWithAuthMock.mock.calls.filter(([url]) => String(url).includes('/topology')).every(([, opts]) => !opts?.method || opts.method === 'GET')).toBe(true);
    unmount(); vi.unstubAllGlobals();
  });

  it('opens the Activity view when "View all activity" is clicked, without a refresh', async () => {
    const user = userEvent.setup();
    render(<DeviceDetails device={device} />);

    const link = await screen.findByRole('link', { name: /View all activity/i });
    await user.click(link);

    const panel = await screen.findByTestId('event-log-viewer-stub');
    expect(panel.dataset.deviceId).toBe('device-1');
    expect(window.location.hash).toBe('#activities');
    // Astro's router must never have seen the click: if it had, it would have
    // pushState'd the fragment and no hashchange would ever fire.
    expect(router.intercepted).toHaveLength(0);
  });

  it('opens the Alerts view when the pinned open-alerts link is clicked', async () => {
    const user = userEvent.setup();
    render(<DeviceDetails device={device} />);

    const link = await screen.findByRole('link', { name: /open alerts\s*View/i });
    await user.click(link);

    expect(await screen.findByTestId('alert-history-stub')).toBeInTheDocument();
    expect(window.location.hash).toBe('#alerts');
    expect(router.intercepted).toHaveLength(0);
  });

  it('opens the open tickets that the Overview counted', async () => {
    const user = userEvent.setup();
    render(<DeviceDetails device={device} />);

    await user.click(await screen.findByRole('link', { name: '3 open tickets' }));

    expect(await screen.findByTestId('device-tickets-status')).toHaveValue('group-open');
    expect(window.location.hash).toBe('#tickets&ticketStatus=group-open');
    expect(router.intercepted).toHaveLength(0);
  });

  it.each([
    '#activities&actCategory=script&actPage=2',
    '#change-history&changeType=software',
    '#eventlog&logLevel=error&logPage=3',
  ])('leaves the filters of %s behind when another tab is opened', async (address) => {
    const user = userEvent.setup();
    window.location.hash = address;
    render(<DeviceDetails device={device} />);
    await user.click(await screen.findByRole('tab', { name: /^overview/i }));
    expect(window.location.hash).not.toMatch(/act[A-Z]|change[A-Z]|log[A-Z]/);
  });

  it('keeps both links as real anchors carrying their fragment href', async () => {
    render(<DeviceDetails device={device} />);

    expect(await screen.findByRole('link', { name: /View all activity/i })).toHaveAttribute(
      'href',
      '#activities'
    );
    expect(screen.getByRole('link', { name: /open alerts\s*View/i })).toHaveAttribute(
      'href',
      '#alerts'
    );
  });
});
