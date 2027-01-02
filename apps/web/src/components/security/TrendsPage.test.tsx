import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth,
}));
// jsdom has no size, so the real chart draws nothing: these draw what the axis and the tooltip are told to write.
vi.mock('recharts', () => {
  const Nothing = () => null;
  return {
    CartesianGrid: Nothing, Legend: Nothing, YAxis: Nothing,
    Line: ({ name, dataKey }: { name?: string; dataKey?: string }) => <p data-testid={`line-${dataKey}`}>{name}</p>,
    LineChart: ({ children, data }: { children?: ReactNode; data?: unknown }) => <div data-testid="chart" data-points={JSON.stringify(data)}>{children}</div>,
    ResponsiveContainer: ({ children, width }: { children?: ReactNode; width?: number | string }) => <div data-testid="chart-box" data-width={width}>{children}</div>,
    XAxis: ({ tickFormatter }: { tickFormatter?: (v: string) => string }) => <p data-testid="axis">{tickFormatter?.('2026-12-01') ?? '2026-12-01'}</p>,
    Tooltip: ({ labelFormatter }: { labelFormatter?: (v: string) => string }) => <p data-testid="tooltip">{labelFormatter?.('2026-12-01') ?? '2026-12-01'}</p>,
  };
});

import { formatDate } from '@/lib/dateTimeFormat';
import { useOrgStore } from '@/stores/orgStore';
import TrendsPage from './TrendsPage';

const serve = (trend: string) => fetchWithAuth.mockResolvedValue({
  ok: true,
  status: 200,
  json: async () => ({ data: { period: '30d', dataPoints: [{ timestamp: '2026-12-01', overall: 80 }], summary: { current: 80, previous: 80, change: 0, trend } } }),
});

describe('TrendsPage', () => {
  beforeEach(() => {
    fetchWithAuth.mockReset();
    window.history.replaceState(null, '', '/security/trends');
  });

  it.each([['stable', 'lucide-minus'], ['improving', 'lucide-trending-up'], ['declining', 'lucide-trending-down']])('draws a %s trend with its own sign', async (trend, icon) => {
    serve(trend);
    render(<TrendsPage />);
    expect((await screen.findByTestId('security-trends-current-score')).querySelector('svg')!.getAttribute('class')).toContain(icon);
  });

  it.each([[80, 'text-success-ink'], [79.6, 'text-success-ink'], [79, 'text-warning-ink'], [59.5, 'text-warning-ink'], [59, 'text-destructive-ink']])('colours a score of %s as every other page does', async (current, colour) => {
    fetchWithAuth.mockResolvedValue({
      ok: true, status: 200,
      json: async () => ({ data: { period: '30d', dataPoints: [{ timestamp: '2026-12-01', overall: 80 }], summary: { current, previous: 80, change: 0, trend: 'stable' } } }),
    });
    render(<TrendsPage />);
    expect(within(await screen.findByTestId('security-trends-current-score')).getByText(String(current))).toHaveClass(colour);
  });

  it('writes the days of the chart in the user\'s date format', async () => {
    serve('stable');
    render(<TrendsPage />);
    const day = formatDate(new Date(2026, 11, 1));
    expect(await screen.findByTestId('axis')).toHaveTextContent(day);
    expect(screen.getByTestId('tooltip')).toHaveTextContent(day);
  });

  it('keeps the period in the address', async () => {
    window.history.replaceState(null, '', '/security/trends#90d');
    serve('stable');
    render(<TrendsPage />);
    await waitFor(() => expect(fetchWithAuth.mock.lastCall?.[0]).toBe('/security/trends?period=90d'));
    fireEvent.click(screen.getByRole('button', { name: '7 Days' }));
    await waitFor(() => expect(fetchWithAuth.mock.lastCall?.[0]).toBe('/security/trends?period=7d'));
    expect(window.location.hash).toBe('#7d');
  });
});

describe('Whose trend it is', () => {
  const scope = (state: object) => act(() => useOrgStore.setState({ organizations: [{ id: 'org-a', name: 'Alpha Org' }, { id: 'org-b', name: 'Beta Org' }], ...state } as never));
  afterEach(() => act(() => useOrgStore.setState({ currentOrgId: null, allOrgs: false, organizations: [] } as never)));
  beforeEach(() => {
    fetchWithAuth.mockReset();
    window.history.replaceState(null, '', '/security/trends');
  });
  const points = () => JSON.parse(screen.getByTestId('chart').dataset.points!);
  const answer = (data: Array<Record<string, unknown>>) => ({
    ok: true, status: 200, json: async () => ({ data: { period: '30d', dataPoints: data, summary: { current: 80, previous: 80, change: 0, trend: 'stable' } } }),
  });
  /** What one organization answers; the others and all together answer 80. */
  const serveOrg = (one: () => unknown) => fetchWithAuth.mockImplementation(async (_url: string, init?: { orgIdOverride?: string }) =>
    (init?.orgIdOverride === 'org-b' ? one() : answer([{ timestamp: '2026-12-01', overall: 80 }, { timestamp: '2026-12-02', overall: 81 }])));

  it('says that it is of all organizations, then of the one chosen, and drops the former trend at once', async () => {
    serve('stable');
    scope({ currentOrgId: null, allOrgs: true });
    render(<TrendsPage />);
    expect(await screen.findByText('Score movement over time · All organizations together')).toBeInTheDocument();
    await screen.findByTestId('security-trends-current-score');
    fetchWithAuth.mockReturnValue(new Promise(() => {}));
    scope({ currentOrgId: 'org-a', allOrgs: false });
    expect(screen.getByText('Score movement over time · Organization: Alpha Org')).toBeInTheDocument();
    expect(screen.queryByTestId('security-trends-current-score')).toBeNull();
    expect(screen.queryByTestId('security-trends-compare')).toBeNull();
  });

  it('draws one organization beside all of them, day by day', async () => {
    serveOrg(() => answer([{ timestamp: '2026-12-02', overall: 55 }, { timestamp: '2026-12-03', overall: 56 }]));
    scope({ currentOrgId: null, allOrgs: true });
    render(<TrendsPage />);
    fireEvent.change(await screen.findByRole('combobox', { name: 'Compare with' }), { target: { value: 'org-b' } });
    expect(await screen.findByTestId('line-compared')).toHaveTextContent('Beta Org, overall');
    expect(points()).toEqual([
      { timestamp: '2026-12-01', overall: 80 }, { timestamp: '2026-12-02', overall: 81, compared: 55 }, { timestamp: '2026-12-03', compared: 56 },
    ]);
    expect(screen.getByTestId('security-trends-current-score')).toHaveTextContent('80');
    fireEvent.change(screen.getByTestId('security-trends-compare'), { target: { value: '' } });
    expect(screen.queryByTestId('line-compared')).toBeNull();
    expect(points()).toHaveLength(2);
  });

  it('keeps the compared organization in the address, beside the period', async () => {
    window.history.replaceState(null, '', '/security/trends#90d&compare=org-b');
    serveOrg(() => answer([{ timestamp: '2026-12-02', overall: 55 }]));
    scope({ currentOrgId: null, allOrgs: true });
    render(<TrendsPage />);
    expect(await screen.findByTestId('line-compared')).toHaveTextContent('Beta Org, overall');
    fireEvent.click(screen.getByRole('button', { name: '7 Days' }));
    expect(window.location.hash).toBe('#7d&compare=org-b');
    fireEvent.change(await screen.findByTestId('security-trends-compare'), { target: { value: '' } });
    expect(window.location.hash).toBe('#7d');
  });

  it('says that the other trend could not be read, keeps the first, and reads it again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    let works = false;
    serveOrg(() => (works ? answer([{ timestamp: '2026-12-02', overall: 55 }]) : { ok: false, status: 500, json: async () => ({}) }));
    scope({ currentOrgId: null, allOrgs: true });
    render(<TrendsPage />);
    fireEvent.change(await screen.findByTestId('security-trends-compare'), { target: { value: 'org-b' } });
    expect(await screen.findByTestId('security-trends-compare-error')).toHaveTextContent('The trend of Beta Org could not be loaded.');
    expect(points()).toHaveLength(2);
    works = true;
    fireEvent.click(screen.getByTestId('security-trends-compare-retry'));
    expect(await screen.findByTestId('line-compared')).toBeInTheDocument();
  });

  it('drops the late answer of the comparison once one organization is chosen', async () => {
    let late!: (value: unknown) => void;
    serveOrg(() => new Promise((resolve) => { late = resolve; }));
    window.history.replaceState(null, '', '/security/trends#30d&compare=org-b');
    scope({ currentOrgId: null, allOrgs: true });
    render(<TrendsPage />);
    await screen.findByTestId('security-trends-current-score');
    scope({ currentOrgId: 'org-a', allOrgs: false });
    await act(async () => late(answer([{ timestamp: '2026-12-02', overall: 55 }])));
    await screen.findByTestId('security-trends-current-score');
    expect(screen.queryByTestId('line-compared')).toBeNull();
    expect(points().some((point: object) => 'compared' in point)).toBe(false);
  });

  it('says that the other organization has no measured device', async () => {
    serveOrg(() => answer([]));
    scope({ currentOrgId: null, allOrgs: true });
    render(<TrendsPage />);
    fireEvent.change(await screen.findByTestId('security-trends-compare'), { target: { value: 'org-b' } });
    expect(await screen.findByTestId('security-trends-compare-none')).toHaveTextContent('Beta Org has no measured device in this period.');
  });
});

it('the chart is as wide as the sheet while the browser prints', async () => {
  window.history.replaceState(null, '', '/security/trends');
  serve('stable');
  render(<TrendsPage />);
  expect((await screen.findByTestId('chart-box')).dataset.width).toBe('100%');
  fireEvent(window, new Event('beforeprint'));
  expect(screen.getByTestId('chart-box').dataset.width).toBe('620');
});
