import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (selector: (state: unknown) => unknown) => selector({ user: { permissions: [{ resource: '*', action: '*' }] } })
}));

const charts = vi.hoisted(() => ({ props: [] as Array<{ title: string; data: Array<Record<string, unknown>> }> }));
vi.mock('./ChartWidget', async (orig) => ({
  ...(await orig<typeof import('./ChartWidget')>()),
  default: (props: { title: string; data: Array<Record<string, unknown>> }) => {
    charts.props.push(props);
    return <div data-testid={`chart-${props.title}`} />;
  },
}));

import AnalyticsPage, { normalizePerformanceData } from './AnalyticsPage';
import { lonePoints } from './ChartWidget';
import GaugeWidget from './GaugeWidget';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { metricHref } from '../dashboard/dashboardLinks';

const fetchMock = vi.mocked(fetchWithAuth);

const respond = (body: unknown, status = 200): Response =>
  ({
    ok: status < 300,
    status,
    statusText: status < 300 ? 'OK' : 'Error',
    text: async () => JSON.stringify(body),
    json: async () => body,
  }) as unknown as Response;

const FAIL = Symbol('fail');
let routes: Record<string, unknown> = {};

beforeEach(() => {
  charts.props.length = 0;
  window.location.hash = '';
  useOrgStore.setState({ currentOrgId: null, organizations: [] });
  routes = {
    '/metrics': { data: { uptime: 99.5, sessions: 4, devices: { total: 10, online: 6, offline: 4, byStatus: { online: 6, offline: 3, maintenance: 1 } } } },
    '/analytics/executive-summary': {
      data: { devices: { total: 10, online: 6, offline: 4, byStatus: { online: 6, offline: 3, maintenance: 1 } }, offlineDevices: 4 },
    },
    '/alerts/summary': {
      bySeverity: { critical: 1, high: 5, medium: 7, low: 0, info: 0 },
      openBySeverity: { critical: 2, high: 9, medium: 8, low: 0, info: 0 },
    },
    '/policies/compliance/stats': { data: { complianceRate: 95, complianceOverview: { compliant: 95, non_compliant: 5 } } },
    '/analytics/sla': { data: [] },
    '/devices': { data: [{ id: 'd-1' }] },
  };
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (input) => {
    const path = String(input).split('?')[0]!;
    const body = path in routes ? routes[path] : {};
    return body === FAIL ? respond({ error: 'boom' }, 500) : respond(body);
  });
});

const settled = () => screen.findByText(/^Updated /);
const tile = (key: string) => screen.getByTestId(`analytics-tile-${key}`);

describe('tiles show what was measured (F1)', () => {
  it('a failed read of the metrics is a missing value, never 0, with an error and Retry', async () => {
    routes['/metrics'] = FAIL;
    render(<AnalyticsPage />);
    await settled();
    for (const key of ['uptime', 'sessions']) {
      expect(tile(key)).toHaveTextContent('This figure could not be loaded');
      expect(tile(key)).not.toHaveTextContent(/\d/);
    }
    // The devices came from the other read.
    expect(tile('devices')).toHaveTextContent('10');
    expect(screen.getByText('Unable to load: Key figures')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });

  it('when the summary fails too, no device figure is made up', async () => {
    routes['/metrics'] = FAIL;
    routes['/analytics/executive-summary'] = FAIL;
    render(<AnalyticsPage />);
    await settled();
    for (const key of ['devices', 'offline']) {
      expect(tile(key)).toHaveTextContent('This figure could not be loaded');
      expect(tile(key)).not.toHaveTextContent(/\d/);
    }
  });

  it.each([
    ['there is no device', { total: 0, online: 0, pending: 0 }],
    ['every device is still to enroll', { total: 3, online: 0, pending: 3 }],
  ])('uptime is not a measured zero when %s', async (_name, devices) => {
    routes['/metrics'] = { data: { uptime: 0, sessions: 0, devices } };
    render(<AnalyticsPage />);
    await settled();
    expect(tile('uptime')).toHaveTextContent('No enrolled device to measure');
    expect(tile('uptime')).not.toHaveTextContent(/\d/);
    expect(tile('uptime').innerHTML).not.toContain('text-destructive');
    expect(tile('sessions')).toHaveTextContent(/0$/);
  });

  it('a measured 0 stays a 0', async () => {
    routes['/metrics'] = { data: { uptime: 0, sessions: 0 } };
    render(<AnalyticsPage />);
    await settled();
    expect(tile('uptime')).toHaveTextContent('0.00%');
    expect(tile('sessions')).toHaveTextContent(/0$/);
  });
});

describe('Offline and Critical are the sets of the dashboard, and open them (F3, F4, F11)', () => {
  it('Offline is status offline only, without maintenance, and opens the filtered list', async () => {
    render(<AnalyticsPage />);
    await settled();
    expect(tile('offline')).toHaveTextContent(/3$/);
    expect(screen.getByTestId('analytics-tile-offline-link')).toHaveAttribute('href', metricHref('fleet.legend.offline'));
  });

  it('Critical counts critical open alerts only, names the high ones, and opens the critical list', async () => {
    render(<AnalyticsPage />);
    await settled();
    expect(tile('critical')).toHaveTextContent(/^Critical2.*9 High$/);
    expect(screen.getByTestId('analytics-tile-critical-link')).toHaveAttribute('href', metricHref('kpi.critical'));
  });
});

describe('compliance gauge (F2)', () => {
  it.each([[95, 'good'], [80, 'warning'], [0, 'critical']] as const)('a rate of %s is drawn as %s', async (rate, status) => {
    routes['/policies/compliance/stats'] = { data: { complianceRate: rate, complianceOverview: { compliant: 1, non_compliant: 1 } } };
    render(<AnalyticsPage />);
    await settled();
    expect(screen.getByTestId('analytics-gauge')).toHaveAttribute('data-status', status);
    expect(screen.getByText(`${rate}%`)).toBeInTheDocument();
  });

  it('a failed read draws no gauge and says so', async () => {
    routes['/policies/compliance/stats'] = FAIL;
    render(<AnalyticsPage />);
    await settled();
    expect(screen.queryByTestId('analytics-gauge')).toBeNull();
    expect(screen.getByText('The compliance figure could not be loaded')).toBeInTheDocument();
  });

  it('a gauge where high is worse keeps its direction', () => {
    render(<GaugeWidget title="Load" value={95} thresholds={{ warning: 70, critical: 90 }} />);
    expect(screen.getByTestId('analytics-gauge')).toHaveAttribute('data-status', 'critical');
  });
});

describe('SLA agreements (F6)', () => {
  beforeEach(() => {
    window.location.hash = 'sla';
    useOrgStore.setState({ currentOrgId: null, organizations: [{ id: 'o-1', name: 'Acme' }, { id: 'o-2', name: 'Beta' }] as never });
    routes['/analytics/sla'] = {
      data: [{ id: 's-1', name: 'Gold', orgId: 'o-1', uptimeTarget: 99 }, { id: 's-2', name: 'Silver', orgId: 'o-2', uptimeTarget: 95 }],
      pagination: { page: 1, limit: 100, total: 2 },
    };
    routes['/analytics/sla/s-1/compliance'] = { liveUptime: 99.9, uptimeTarget: 99 };
    routes['/analytics/sla/s-2/compliance'] = { liveUptime: 91.25, uptimeTarget: 95 };
  });

  it('says how many there are and shows the one that is chosen', async () => {
    render(<AnalyticsPage />);
    await settled();
    expect(screen.getByTestId('analytics-sla-count')).toHaveTextContent('Showing 1 of 2 agreements');
    const select = screen.getByTestId('analytics-sla-select');
    expect(within(select).getAllByRole('option').map((o) => o.textContent)).toEqual(['Gold · Acme', 'Silver · Beta']);
    expect(screen.getByTestId('analytics-sla-card')).toHaveTextContent('99.90%');

    fireEvent.change(select, { target: { value: 's-2' } });
    await waitFor(() => expect(screen.getByTestId('analytics-sla-card')).toHaveTextContent('91.25%'));
    expect(screen.getByTestId('analytics-sla-card')).toHaveTextContent('Silver');

    // A refresh keeps the choice.
    fireEvent.click(screen.getByRole('button', { name: /refresh/i }));
    await waitFor(() => expect(screen.getByRole('button', { name: /refresh/i })).toBeEnabled());
    expect(screen.getByTestId('analytics-sla-card')).toHaveTextContent('91.25%');
  });

  it('says when the list itself is cut', async () => {
    (routes['/analytics/sla'] as { pagination: { total: number } }).pagination.total = 130;
    render(<AnalyticsPage />);
    await settled();
    expect(screen.getByTestId('analytics-sla-count')).toHaveTextContent('Showing 1 of 130 agreements. The list offers the 2 changed last.');
  });

  it('a chosen agreement without a figure is an error with Retry, not the figure of the last one', async () => {
    routes['/analytics/sla/s-2/compliance'] = FAIL;
    render(<AnalyticsPage />);
    await settled();
    fireEvent.change(screen.getByTestId('analytics-sla-select'), { target: { value: 's-2' } });
    expect(await screen.findByTestId('analytics-sla-error')).toBeInTheDocument();
    expect(screen.queryByTestId('analytics-sla-card')).toBeNull();
    routes['/analytics/sla/s-2/compliance'] = { liveUptime: 91.25, uptimeTarget: 95 };
    fireEvent.click(screen.getByTestId('analytics-sla-error-retry'));
    await waitFor(() => expect(screen.getByTestId('analytics-sla-card')).toHaveTextContent('91.25%'));
  });

  it('a refresh that fails while a figure is still read does not load for ever', async () => {
    render(<AnalyticsPage />);
    await settled();
    const answer = fetchMock.getMockImplementation()!;
    let finish!: (value: Response) => void;
    fetchMock.mockImplementation(async (input, init) => String(input).includes('/s-2/compliance')
      ? new Promise<Response>((resolve) => { finish = resolve; })
      : answer(input, init));
    fireEvent.change(screen.getByTestId('analytics-sla-select'), { target: { value: 's-2' } });
    await waitFor(() => expect(document.querySelector('[aria-busy="true"]')).not.toBeNull());

    routes['/analytics/sla'] = FAIL;
    fireEvent.click(screen.getByRole('button', { name: /refresh/i }));
    expect(await screen.findByText('Unable to load: Service levels')).toBeInTheDocument();
    await act(async () => finish(respond({ liveUptime: 91.25, uptimeTarget: 95 })));
    expect(document.querySelector('[aria-busy="true"]')).toBeNull();
  });

  it('one agreement needs no choice', async () => {
    routes['/analytics/sla'] = { data: [{ id: 's-1', name: 'Gold' }], pagination: { total: 1 } };
    render(<AnalyticsPage />);
    await settled();
    expect(screen.getByTestId('analytics-sla-card')).toBeInTheDocument();
    expect(screen.queryByTestId('analytics-sla-picker')).toBeNull();
  });
});

describe('query builder', () => {
  const openBuilder = async () => {
    render(<AnalyticsPage />);
    await settled();
    fireEvent.click(screen.getByRole('button', { name: /Query Builder/ }));
  };
  const posts = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST');

  it('a custom range asks for the missing date instead of running over 30 days (F7)', async () => {
    await openBuilder();
    fireEvent.change(screen.getByTestId('query-builder-time-range'), { target: { value: 'custom' } });
    expect(screen.getByTestId('query-builder-dates-missing')).toBeInTheDocument();
    fireEvent.change(screen.getByTestId('query-builder-start-date'), { target: { value: '2026-12-01' } });
    expect(screen.getByTestId('query-builder-dates-missing')).toBeInTheDocument();
    expect(screen.getByTestId('query-builder-run')).toBeDisabled();

    fireEvent.change(screen.getByTestId('query-builder-end-date'), { target: { value: '2026-12-03' } });
    expect(screen.queryByTestId('query-builder-dates-missing')).toBeNull();
    fireEvent.click(screen.getByTestId('query-builder-run'));
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(JSON.parse(String(posts()[0]![1]!.body))).toMatchObject({ startTime: '2026-12-01', endTime: '2026-12-03' });
  });

  it('a point without a value stays without one (F10)', async () => {
    routes['/api/analytics/query'] = {
      series: [{ data: [
        { timestamp: '2026-12-01T00:00:00Z', value: 10 },
        { timestamp: '2026-12-01T01:00:00Z', value: null },
        { timestamp: '2026-12-01T02:00:00Z', value: 0 },
      ] }],
    };
    await openBuilder();
    fireEvent.click(screen.getByTestId('query-builder-run'));
    await screen.findByTestId('chart-CPU Utilization');
    expect(charts.props.filter((p) => p.title === 'CPU Utilization').at(-1)!.data.map((d) => d.value)).toEqual([10, null, 0]);
  });
});

describe('gaps in a line (F10)', () => {
  it('a time with only one of processor and memory has no value for the other', () => {
    expect(normalizePerformanceData({ cpu: [{ timestamp: 'a', value: 5 }], memory: [{ timestamp: 'b', value: 6 }] })).toEqual([
      { timestamp: 'a', cpu: 5, memory: null },
      { timestamp: 'b', cpu: null, memory: 6 },
    ]);
  });

  it('a value between two gaps is drawn as a dot, so it does not vanish', () => {
    const data = [{ v: null }, { v: 3 }, { v: null }, { v: 4 }, { v: 5 }];
    expect([...lonePoints(data, 'v')]).toEqual([1]);
  });
});
