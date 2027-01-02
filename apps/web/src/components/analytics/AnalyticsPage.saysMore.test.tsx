import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import AnalyticsPage from './AnalyticsPage';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (selector: (state: unknown) => unknown) => selector({ user: { permissions: [] } })
}));

const fetchMock = vi.mocked(fetchWithAuth);

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = ResizeObserverStub;

// jsdom lays nothing out: without a width the tab strip folds into "More".
Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 1200 });

const respond = (body: unknown): Response =>
  ({ ok: true, status: 200, statusText: 'OK', text: async () => JSON.stringify(body), json: async () => body }) as unknown as Response;

let routes: Record<string, unknown> = {};
const openHash = (hash: string) => window.history.replaceState(null, '', `/analytics${hash}`);

beforeEach(() => {
  routes = {};
  openHash('');
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (input) => {
    const path = String(input).split('?')[0]!;
    return respond(path in routes ? routes[path] : {});
  });
});

const requested = (path: string) =>
  fetchMock.mock.calls.map((call) => String(call[0])).filter((url) => url.split('?')[0] === path);
const settled = () => screen.findByText(/^Updated /);
const dateRange = () => screen.getByRole('combobox', { name: 'Date range' });

describe('what the figures count', () => {
  it('the alert counts say that they are open alerts and ignore the date range', async () => {
    routes['/alerts/summary'] = { bySeverity: { critical: 2, high: 0, medium: 0, low: 0 } };
    render(<AnalyticsPage />);
    await settled();
    expect(screen.getByTestId('analytics-alerts-now')).toHaveTextContent('Alerts that are open now. The date range does not change these counts.');
  });

  it('the tiles say which of them follows the date range', async () => {
    render(<AnalyticsPage />);
    await settled();
    expect(screen.getByTestId('analytics-tiles-now')).toHaveTextContent('Only the remote sessions follow the date range. The other figures are as of now.');
  });
});

describe('query builder', () => {
  const open = async () => {
    render(<AnalyticsPage />);
    await settled();
    fireEvent.click(screen.getByRole('button', { name: /Query Builder/ }));
  };

  it('calls the network metric incoming, in the list and over its chart', async () => {
    routes['/devices'] = { data: [{ id: 'd-1' }] };
    routes['/api/analytics/query'] = { series: [{ data: [{ timestamp: '2026-12-01T00:00:00Z', value: 3 }] }] };
    await open();
    const metric = screen.getByRole('combobox', { name: 'Metric name' });
    expect(within(metric).queryByRole('option', { name: 'Network Throughput' })).toBeNull();
    fireEvent.change(metric, { target: { value: 'Network Throughput' } });
    expect(within(metric).getByRole('option', { name: 'Network throughput, incoming only (bytes/s)' })).toHaveProperty('selected', true);
    fireEvent.click(screen.getByTestId('query-builder-run'));
    expect(await screen.findByRole('heading', { name: 'Network throughput, incoming only (bytes/s)' })).toBeInTheDocument();
  });

  it.each([
    [1, 'The query covers the 1 device that is online now. Offline devices are left out.'],
    [2, 'The query covers the 2 devices that are online now. Offline devices are left out.'],
    [0, 'No device is online now, so there is nothing to query. Offline devices are left out.']
  ])('with %i devices online it says that offline devices are left out', async (count, text) => {
    routes['/devices'] = { data: Array.from({ length: count }, (_, i) => ({ id: `d-${i}` })) };
    await open();
    expect(screen.getByTestId('analytics-query-coverage')).toHaveTextContent(text);
  });

  it('says nothing about the devices when they could not be read', async () => {
    fetchMock.mockImplementation(async (input) => String(input).startsWith('/devices?')
      ? ({ ok: false, status: 500, statusText: 'x', text: async () => '' }) as unknown as Response
      : respond({}));
    await open();
    expect(screen.queryByTestId('analytics-query-coverage')).toBeNull();
  });
});

describe('the address holds the view', () => {
  it('opens the range it names and asks for no other', async () => {
    openHash('#capacity&range=7d');
    render(<AnalyticsPage />);
    await settled();
    expect(dateRange()).toHaveValue('7d');
    expect(requested('/metrics/trends')).toEqual(['/metrics/trends?range=7d']);
    expect(screen.getByRole('tab', { name: 'Capacity Planning' })).toHaveAttribute('aria-selected', 'true');
  });

  it('opens a custom range with its dates', async () => {
    openHash('#operations&range=custom&from=2026-01-01&to=2026-01-31');
    render(<AnalyticsPage />);
    await settled();
    expect(requested('/metrics/trends')).toEqual(['/metrics/trends?startDate=2026-01-01&endDate=2026-01-31']);
    expect(screen.getByLabelText('Start date')).toHaveValue('2026-01-01');
    expect(screen.getByLabelText('End date')).toHaveValue('2026-01-31');
  });

  it.each(['#operations&range=custom', '#operations&range=custom&from=2026-02-01&to=2026-01-01', '#operations&range=9y'])(
    '%s is not a range: it opens the last 30 days', async (hash) => {
      openHash(hash);
      render(<AnalyticsPage />);
      await settled();
      expect(dateRange()).toHaveValue('30d');
      expect(requested('/metrics/trends')).toEqual(['/metrics/trends?range=30d']);
    });

  it('takes the choice of a range, and keeps it when the tab changes', async () => {
    render(<AnalyticsPage />);
    await settled();
    fireEvent.change(dateRange(), { target: { value: '24h' } });
    expect(window.location.hash).toBe('#operations&range=24h');
    fireEvent.click(screen.getByRole('tab', { name: 'SLA Compliance' }));
    expect(window.location.hash).toBe('#sla&range=24h');
    expect(dateRange()).toHaveValue('24h');
  });

  it('takes a custom range when it is applied, not while it is typed', async () => {
    openHash('#operations&range=custom&from=2026-01-01&to=2026-01-31');
    render(<AnalyticsPage />);
    await settled();
    fireEvent.change(screen.getByLabelText('End date'), { target: { value: '2026-01-15' } });
    expect(window.location.hash).toContain('to=2026-01-31');
    fireEvent.click(screen.getByTestId('analytics-custom-range-apply'));
    expect(window.location.hash).toBe('#operations&range=custom&from=2026-01-01&to=2026-01-15');
  });

  it('Back to an address with another range reads that range', async () => {
    openHash('#operations&range=7d');
    render(<AnalyticsPage />);
    await settled();
    openHash('#operations&range=24h');
    fireEvent(window, new HashChangeEvent('hashchange'));
    await waitFor(() => expect(requested('/metrics/trends').at(-1)).toBe('/metrics/trends?range=24h'));
    expect(dateRange()).toHaveValue('24h');
  });

  it('a late answer for the range before does not replace the newer one', async () => {
    let late!: (r: Response) => void;
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/metrics?range=30d') return new Promise<Response>((resolve) => { late = resolve; });
      if (url === '/metrics?range=7d') return respond({ sessions: 7 });
      return respond({});
    });
    render(<AnalyticsPage />);
    await waitFor(() => expect(late).toBeDefined());
    fireEvent.change(dateRange(), { target: { value: '7d' } });
    await waitFor(() => expect(screen.getByTestId('analytics-tile-sessions')).toHaveTextContent('7'));
    await act(async () => { late(respond({ sessions: 30 })); });
    expect(screen.getByTestId('analytics-tile-sessions')).toHaveTextContent('7');
    expect(screen.getByTestId('analytics-tile-sessions')).not.toHaveTextContent('30');
  });
});

describe('tabs', () => {
  it('an arrow key goes to the next tab, and each tab names its panel', async () => {
    render(<AnalyticsPage />);
    await settled();
    const first = screen.getByRole('tab', { name: 'Operations Overview' });
    first.focus();
    fireEvent.keyDown(first, { key: 'ArrowRight' });
    const second = screen.getByRole('tab', { name: 'Capacity Planning' });
    expect(second).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tabpanel')).toHaveAttribute('id', second.getAttribute('aria-controls'));
    expect(screen.getByRole('tabpanel')).toHaveAccessibleName('Capacity Planning');
  });
});
