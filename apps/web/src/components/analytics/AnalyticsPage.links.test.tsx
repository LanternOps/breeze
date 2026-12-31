// #15505: each number opens the list of exactly what it counts.
import '@/lib/i18n';
import { cloneElement, type ComponentProps, type ReactElement } from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const auth = vi.hoisted(() => ({ permissions: [] as Array<{ resource: string; action: string }> }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (selector: (state: unknown) => unknown) => selector({ user: { permissions: auth.permissions } }),
}));
const navigateTo = vi.hoisted(() => vi.fn());
vi.mock('@/lib/navigation', () => ({ navigateTo }));
// jsdom lays nothing out: give the charts a size, so the slices are drawn. And draw them at once:
// how long they take to open one after the other depends on how busy the machine is.
vi.mock('recharts', async (orig) => {
  const actual = await orig<typeof import('recharts')>();
  return {
    ...actual,
    Pie: (props: ComponentProps<typeof actual.Pie>) => <actual.Pie {...props} isAnimationActive={false} />,
    ResponsiveContainer: ({ children }: { children: ReactElement<{ width?: number; height?: number }> }) =>
      cloneElement(children, { width: 300, height: 200 }),
  };
});

import AnalyticsPage from './AnalyticsPage';
import { fetchWithAuth } from '../../stores/auth';
import { parseAlertsHash } from '../alerts/alertsHash';
import { parseListHash } from '../shared/list/useListHashState';

const fetchMock = vi.mocked(fetchWithAuth);
const respond = (body: unknown, status = 200): Response =>
  ({ ok: status < 300, status, statusText: 'x', text: async () => JSON.stringify(body), json: async () => body }) as unknown as Response;

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = ResizeObserverStub;

const EVERYTHING = [{ resource: '*', action: '*' }];
const FAIL = Symbol('fail');
let routes: Record<string, unknown> = {};
const originalTz = process.env.TZ;

const summary = (trendData: unknown[]) => ({
  data: {
    devices: { total: 10, online: 6, offline: 4, byStatus: { online: 6, offline: 3, maintenance: 1 } },
    trendData,
    trendLabel: 'Weekly enrollments',
  },
});

beforeEach(() => {
  auth.permissions = EVERYTHING;
  navigateTo.mockReset();
  window.history.replaceState(null, '', '/analytics');
  routes = {
    '/metrics': { data: { uptime: 99.5, sessions: 4 } },
    // As the API sends them: `date_trunc` of a column without a zone, as text.
    '/analytics/executive-summary': summary([
      { timestamp: '2026-12-14 00:00:00', value: 3 },
      { timestamp: '2026-12-21 00:00:00', value: 5 },
    ]),
    '/analytics/os-distribution': [
      { name: 'windows 11', value: 6, osType: 'windows', osVersion: '11' },
      { name: 'linux', value: 2, osType: 'linux', osVersion: '' },
      { name: 'macos 15', value: 1 },
    ],
    '/alerts/summary': { openBySeverity: { critical: 2, high: 9, medium: 8, low: 0, info: 0 } },
    '/analytics/sla': { data: [] },
  };
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (input) => {
    const path = String(input).split('?')[0]!;
    const body = path in routes ? routes[path] : {};
    return body === FAIL ? respond({ error: 'boom' }, 500) : respond(body);
  });
});

afterEach(() => {
  // No link inside a link, whatever the test drew.
  expect(document.querySelectorAll('a a')).toHaveLength(0);
  if (originalTz === undefined) delete process.env.TZ;
  else process.env.TZ = originalTz;
});

const open = async () => {
  render(<AnalyticsPage />);
  await screen.findByText(/^Updated /);
};
const hrefOf = (testId: string) => screen.getByTestId(testId).getAttribute('href')!;
const hashOf = (href: string) => href.slice(href.indexOf('#'));

const expectDevices = (href: string, conditions: unknown[] | null, removed = false) => {
  expect(href).toMatch(/^\/devices#/);
  const parsed = parseListHash(hashOf(href));
  expect(parsed.cls).toBe('agent');
  expect(parsed.filter).toEqual(conditions && { operator: 'AND', conditions });
  expect(new URLSearchParams(hashOf(href).slice(1)).get('removed')).toBe(removed ? '1' : null);
};
const expectOpenAlerts = (href: string, severity: string) => {
  expect(href).toMatch(/^\/alerts#/);
  expect(parseAlertsHash(hashOf(href)).filter).toEqual({
    operator: 'AND',
    conditions: [
      { field: 'status', operator: 'in', value: ['active', 'acknowledged'] },
      { field: 'severity', operator: 'equals', value: severity },
    ],
  });
};
const week = (from: string, lastDay: string) => [
  { field: 'enrolledAt', operator: 'between', value: { from: `${from}T00:00:00.000Z`, to: `${lastDay}T23:59:59.999999Z` } },
];

describe('tiles', () => {
  it('the online number has a link of its own beside the link of the tile', async () => {
    await open();
    const tile = within(screen.getByTestId('analytics-tile-devices'));
    expect(tile.getAllByRole('link')).toHaveLength(2);
    expectDevices(tile.getByRole('link', { name: 'Total devices 10' }).getAttribute('href')!, null);
    expect(tile.getByRole('link', { name: /^6 online$/i })).toBe(screen.getByTestId('analytics-tile-devices-sub-link'));
    expectDevices(hrefOf('analytics-tile-devices-sub-link'), [{ field: 'status', operator: 'equals', value: 'online' }]);
  });

  it('the high number has a link of its own beside the link of the tile', async () => {
    await open();
    const tile = within(screen.getByTestId('analytics-tile-critical'));
    expect(tile.getAllByRole('link')).toHaveLength(2);
    expectOpenAlerts(tile.getByRole('link', { name: 'Critical 2' }).getAttribute('href')!, 'critical');
    expect(tile.getByRole('link', { name: '9 High' })).toBe(screen.getByTestId('analytics-tile-critical-sub-link'));
    expectOpenAlerts(hrefOf('analytics-tile-critical-sub-link'), 'high');
  });

  it('the link of the tile covers the tile, and the other one lies over it', async () => {
    await open();
    expect(screen.getByTestId('analytics-tile-critical')).toHaveClass('relative');
    expect(screen.getByTestId('analytics-tile-critical-link')).toHaveClass('after:absolute', 'after:inset-0');
    expect(screen.getByTestId('analytics-tile-critical-sub-link')).toHaveClass('relative', 'z-10');
    for (const link of within(screen.getByTestId('analytics-tile-critical')).getAllByRole('link')) {
      expect(link).not.toHaveAttribute('tabindex');
    }
  });

  it('a zero is a link, as it is on the dashboard', async () => {
    routes['/alerts/summary'] = { openBySeverity: { critical: 0, high: 0, medium: 0, low: 0 } };
    await open();
    expectOpenAlerts(hrefOf('analytics-tile-critical-link'), 'critical');
    expectOpenAlerts(hrefOf('analytics-tile-critical-sub-link'), 'high');
  });

  it('a value that was not read is no link', async () => {
    for (const path of ['/metrics', '/analytics/executive-summary', '/alerts/summary']) routes[path] = FAIL;
    await open();
    for (const key of ['sessions', 'devices', 'offline', 'critical']) {
      expect(within(screen.getByTestId(`analytics-tile-${key}`)).queryByRole('link')).toBeNull();
    }
    expect(screen.queryByTestId('analytics-severity-high-link')).toBeNull();
    expect(screen.queryAllByTestId('analytics-week-link')).toHaveLength(0);
  });
});

describe('alert severities', () => {
  it.each(['critical', 'high', 'medium', 'low'])('%s opens the open alerts of that severity', async (severity) => {
    await open();
    expectOpenAlerts(hrefOf(`analytics-severity-${severity}-link`), severity);
  });

  it('the segments open the same lists by mouse, and are no tab stops', async () => {
    await open();
    const segment = screen.getByTestId('analytics-severity-high-segment');
    expect(segment.closest('[aria-hidden="true"]')).not.toBeNull();
    expect(segment).toHaveAttribute('tabindex', '-1');
    expect(segment.getAttribute('href')).toBe(hrefOf('analytics-severity-high-link'));
    expect(screen.getByRole('link', { name: 'High 9' })).toBe(screen.getByTestId('analytics-severity-high-link'));
    expect(screen.queryByTestId('analytics-severity-low-segment')).toBeNull();
  });
});

describe('operating systems', () => {
  const windows11 = [
    { field: 'osType', operator: 'equals', value: 'windows' },
    { field: 'osVersion', operator: 'equals', value: '11' },
  ];

  it('a row opens its type and version; a blank version and a row without the fields are text', async () => {
    await open();
    const links = screen.getAllByTestId('analytics-os-link');
    expect(links.map((link) => link.textContent)).toEqual(['windows 11 6']);
    expectDevices(links[0]!.getAttribute('href')!, windows11);
    expect(screen.getByText('macos 15').closest('a')).toBeNull();
    expect(screen.getByText('linux').closest('a')).toBeNull();
  });

  it('"Other" is text', async () => {
    routes['/analytics/os-distribution'] = Array.from({ length: 7 }, (_, i) => (
      { name: `windows ${i}`, value: 20 - i, osType: 'windows', osVersion: String(i) }
    ));
    await open();
    expect(screen.getAllByTestId('analytics-os-link')).toHaveLength(5);
    expect(screen.getByText('Other').closest('a')).toBeNull();
  });

  it('the fallback counts are text', async () => {
    routes['/analytics/os-distribution'] = null;
    routes['/devices/stats'] = { distribution: { windows: 6 } };
    await open();
    expect(screen.getByText('windows')).toBeInTheDocument();
    expect(screen.queryByTestId('analytics-os-link')).toBeNull();
  });

  it('a slice opens the list of its row, and one without a list opens nothing', async () => {
    await open();
    const slices = document.querySelectorAll('.recharts-pie-sector');
    expect(slices).toHaveLength(3);
    fireEvent.click(slices[2]!);
    expect(navigateTo).not.toHaveBeenCalled();
    fireEvent.click(slices[0]!);
    expect(navigateTo).toHaveBeenCalledExactlyOnceWith(hrefOf('analytics-os-link'));
  });
});

describe.each(['America/Los_Angeles', 'Asia/Tokyo'])('weekly enrollments in %s', (zone) => {
  beforeEach(() => {
    process.env.TZ = zone;
  });

  it('the zone is in force', () => {
    expect(new Date(2026, 11, 21).getTimezoneOffset()).toBe(zone === 'Asia/Tokyo' ? -540 : 480);
  });

  it('each point opens the devices enrolled in its UTC week, removed ones included', async () => {
    await open();
    const links = screen.getAllByTestId('analytics-week-link');
    expect(links.map((link) => link.textContent)).toEqual(['Week of Dec 14 3', 'Week of Dec 21 5']);
    expectDevices(links[0]!.getAttribute('href')!, week('2026-12-14', '2026-12-20'), true);
    expectDevices(links[1]!.getAttribute('href')!, week('2026-12-21', '2026-12-27'), true);
  });

  it.each(['2026-12-21 00:00:00', '2026-12-21T00:00:00.000Z', '2026-12-21 00:00:00+00', '2026-12-21'])(
    'a single week given as %s opens it', async (timestamp) => {
      routes['/analytics/executive-summary'] = summary([{ timestamp, value: 5 }]);
      await open();
      expect(screen.getByTestId('analytics-trend-single-week')).toHaveTextContent('Week of Dec 21');
      expectDevices(hrefOf('analytics-week-link'), week('2026-12-21', '2026-12-27'), true);
    });

  it.each(['Week 3', '2026-12-21T09:30:00Z', '2026-02-30 00:00:00'])('%s is no week, so it is text', async (timestamp) => {
    routes['/analytics/executive-summary'] = summary([{ timestamp, value: 5 }]);
    await open();
    expect(screen.getByTestId('analytics-trend-single-week')).toHaveTextContent('5');
    expect(screen.queryByTestId('analytics-week-link')).toBeNull();
  });
});

it('keyboard focus on a point shows its number, as the pointer does', async () => {
  await open();
  const card = screen.getByTestId('analytics-trend-card');
  expect(within(card).queryByText(/· Week of Dec 14/)).toBeNull();
  fireEvent.focus(screen.getAllByTestId('analytics-week-link')[0]!);
  expect(within(card).getByText(/· Week of Dec 14/)).toBeInTheDocument();
});

describe('a viewer who cannot open the destination sees text', () => {
  it('no devices:read: the alert numbers alone are links', async () => {
    auth.permissions = [{ resource: 'alerts', action: 'read' }];
    await open();
    expect(document.querySelector('a[href^="/devices#"]')).toBeNull();
    expect(screen.getByTestId('analytics-tile-devices')).toHaveTextContent(/10.*6 online/i);
    expect(screen.getByTestId('analytics-tile-critical-sub-link')).toBeInTheDocument();
    fireEvent.click(document.querySelectorAll('.recharts-pie-sector')[0]!);
    expect(navigateTo).not.toHaveBeenCalled();
  });

  it('no alerts:read: the device numbers alone are links', async () => {
    auth.permissions = [{ resource: 'devices', action: 'read' }];
    await open();
    expect(document.querySelector('a[href^="/alerts#"]')).toBeNull();
    expect(screen.getByTestId('analytics-tile-critical')).toHaveTextContent('9 High');
    expect(screen.getByTestId('analytics-tile-devices-sub-link')).toBeInTheDocument();
  });
});
