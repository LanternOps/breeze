import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth,
}));

import EdrSummaryPanel from './EdrSummaryPanel';
import RecommendationsPage from './RecommendationsPage';
import ScoreDetailPage from './ScoreDetailPage';
import TrendsPage from './TrendsPage';
import { answer, deferred, FAULTS, reads, refuse, serve, settle, type Handler } from './readStatesTestKit';

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  // Filters and the period are kept in the address.
  window.history.replaceState(null, '', '/');
});

describe('EDR summary: each provider answers for itself', () => {
  const s1 = () => answer({ integration: { id: 'i1' }, summary: { totalAgents: 10, mappedDevices: 8, infectedAgents: 2, activeThreats: 3, highOrCriticalThreats: 1 } });
  const huntress = () => answer({ integration: { id: 'h1' }, coverage: { totalAgents: 5, mappedAgents: 5, unmappedAgents: 0, offlineAgents: 0 }, incidents: { open: 2 } });
  const coverage = () => answer({ summary: [], data: [], pagination: { limit: 50, offset: 0, total: 0 } });
  let routes: Record<string, Handler>;
  beforeEach(() => { routes = { '/s1/status': s1, '/huntress/status': huntress, '/edr/security-agents/coverage': coverage }; });

  it.each(FAULTS)('names the provider that failed with %s, above the other card, and reads only that one again', async (_name, fault) => {
    routes['/s1/status'] = fault;
    serve(fetchWithAuth, routes);
    render(<EdrSummaryPanel />);
    const card = await screen.findByTestId('edr-card-huntress-open-incidents');
    const notice = screen.getByTestId('edr-s1-failed');
    expect(notice).toHaveTextContent('SentinelOne');
    expect(notice.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    routes['/s1/status'] = s1;
    const retry = screen.getByTestId('edr-s1-retry');
    retry.focus();
    fireEvent.click(retry);
    expect(await screen.findByTestId('edr-card-s1-active-threats')).toHaveTextContent('3');
    expect(screen.queryByTestId('edr-s1-failed')).toBeNull();
    expect(reads(fetchWithAuth, '/s1/status')).toBe(2);
    expect(reads(fetchWithAuth, '/huntress/status')).toBe(1);
    await waitFor(() => expect(document.body).not.toHaveFocus());
  });

  it('says that access to one provider is missing, without a Retry', async () => {
    routes['/huntress/status'] = refuse;
    serve(fetchWithAuth, routes);
    render(<EdrSummaryPanel />);
    expect(await screen.findByTestId('edr-card-s1-active-threats')).toBeInTheDocument();
    expect(screen.getByTestId('edr-huntress-denied')).toHaveTextContent('Huntress');
    // Only people who manage the whole partner may read it: for the others this is no alarm.
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('button', { name: /retry/i })).toBeNull();
  });

  it.each(FAULTS)('offers Retry when no provider could be read (%s)', async (_name, fault) => {
    routes['/s1/status'] = fault;
    routes['/huntress/status'] = fault;
    serve(fetchWithAuth, routes);
    render(<EdrSummaryPanel />);
    const error = await screen.findByTestId('edr-summary-error');
    expect(error).toHaveTextContent("EDR status couldn't be loaded");
    routes['/s1/status'] = s1;
    routes['/huntress/status'] = huntress;
    fireEvent.click(screen.getByTestId('edr-summary-error-retry'));
    expect(await screen.findByTestId('edr-card-s1-active-threats')).toBeInTheDocument();
    expect(await screen.findByTestId('edr-card-huntress-open-incidents')).toBeInTheDocument();
    expect(screen.queryByTestId('edr-summary-error')).toBeNull();
  });

  it('says when the agent coverage of a connected provider could not be read', async () => {
    routes['/edr/security-agents/coverage'] = FAULTS[0]![1];
    serve(fetchWithAuth, routes);
    render(<EdrSummaryPanel />);
    fireEvent.click(await screen.findByTestId('edr-coverage-retry'));
    await waitFor(() => expect(reads(fetchWithAuth, '/edr/security-agents/coverage')).toBe(2));
    expect(reads(fetchWithAuth, '/s1/status')).toBe(1);
  });
});

describe('Recommendations', () => {
  const rec = { id: 'r1', title: 'Enable firewall', description: 'd', priority: 'high', category: 'firewall', status: 'open', impact: 'high', effort: 'low', affectedDevices: 3, steps: [] };
  const summary = { total: 1, open: 1, completed: 0, dismissed: 0, criticalAndHigh: 1, noDataDevices: 0, noData: [] };
  const list = (data: unknown[], over = {}) => () => answer({ data, summary: { ...summary, ...over }, pagination: { page: 1, limit: 50, total: data.length, totalPages: 1 } });
  const NONE = /No recommendations match|No matching/;
  let routes: Record<string, Handler>;

  it('says that no device has sent data yet, not that nothing needs fixing', async () => {
    routes = { '/security/recommendations': list([], { total: 0, open: 0, criticalAndHigh: 0, noDataDevices: null }) };
    serve(fetchWithAuth, routes);
    const { container } = render(<RecommendationsPage />);
    expect(await screen.findByTestId('recommendations-not-measured')).toHaveTextContent('No data yet');
    expect(screen.queryByTestId('recommendations-none')).toBeNull();
    expect(screen.queryByTestId('recommendations-no-match')).toBeNull();
    const zeros = [...container.querySelectorAll('p')].filter((p) => p.textContent === '0');
    expect(zeros).toEqual([]);
  });

  it('tells "nothing to fix" from "no match", and Clear reads without the filter', async () => {
    routes = { '/security/recommendations': (url) => (url.includes('priority=low') ? list([])() : list([rec])()) };
    serve(fetchWithAuth, routes);
    render(<RecommendationsPage />);
    await screen.findByTestId('recommendation-card-r1');
    act(() => {
      window.location.hash = '#priority=low';
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect(await screen.findByTestId('recommendations-no-match')).toBeInTheDocument();
    expect(screen.queryByTestId('recommendations-none')).toBeNull();
    fireEvent.click(screen.getByTestId('recommendations-no-match-clear-filters'));
    expect(await screen.findByTestId('recommendation-card-r1')).toBeInTheDocument();
  });

  it('says that nothing needs fixing when no filter is set', async () => {
    serve(fetchWithAuth, { '/security/recommendations': list([], { total: 0, open: 0, criticalAndHigh: 0 }) });
    render(<RecommendationsPage />);
    expect(await screen.findByTestId('recommendations-none')).toHaveTextContent('Nothing to fix');
    expect(screen.queryByTestId('recommendations-no-match')).toBeNull();
  });

  it.each(FAULTS)('shows only the failure after %s, and Retry reads again', async (_name, fault) => {
    routes = { '/security/recommendations': fault };
    serve(fetchWithAuth, routes);
    render(<RecommendationsPage />);
    const retry = await screen.findByTestId('recommendations-error-retry');
    expect(screen.queryByText(NONE)).toBeNull();
    expect(screen.queryByTestId('recommendations-none')).toBeNull();
    routes['/security/recommendations'] = list([rec]);
    fireEvent.click(retry);
    expect(await screen.findByTestId('recommendation-card-r1')).toBeInTheDocument();
    expect(screen.queryByTestId('recommendations-error')).toBeNull();
  });

  it('keeps no row of the filter before when the next one fails', async () => {
    routes = { '/security/recommendations': (url) => (url.includes('priority=low') ? answer({}, 500) : list([rec])()) };
    serve(fetchWithAuth, routes);
    render(<RecommendationsPage />);
    await screen.findByTestId('recommendation-card-r1');
    act(() => {
      window.location.hash = '#priority=low';
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect(await screen.findByTestId('recommendations-error')).toBeInTheDocument();
    expect(screen.queryByTestId('recommendation-card-r1')).toBeNull();
  });
});

describe('Security score', () => {
  const score = (devicesAudited: number) => () => answer({ data: {
    overallScore: devicesAudited ? 82 : 0, grade: devicesAudited ? 'B' : 'F', devicesAudited,
    components: [{ category: 'antivirus', label: 'Antivirus', score: devicesAudited ? 82 : 0, weight: 20, status: devicesAudited ? 'good' : 'critical', affectedDevices: 0, totalDevices: devicesAudited }],
  } });

  it('says that no device was measured yet, without a score, a grade or a category', async () => {
    serve(fetchWithAuth, { '/security/score-breakdown': score(0) });
    render(<ScoreDetailPage />);
    expect(await screen.findByTestId('security-score-not-measured')).toHaveTextContent('No device was measured yet');
    for (const text of ['0/100', 'F', 'critical', 'Antivirus']) expect(screen.queryByText(text)).toBeNull();
  });

  it('says how many devices sent no data beside the affected ones, and gives no score to an unmeasured part', async () => {
    const part = (category: string, over: object) => ({ category, label: 'From the API', weight: 10, totalDevices: 9, ...over });
    serve(fetchWithAuth, { '/security/score-breakdown': () => answer({ data: {
      overallScore: 71, grade: 'C', devicesAudited: 9,
      components: [
        part('av_health', { score: 60, status: 'critical', affectedDevices: 2, noDataDevices: 7 }),
        part('open_ports', { score: null, status: 'no_data', affectedDevices: 0, noDataDevices: 9 }),
        part('firewall', { score: 95, status: 'good', affectedDevices: 0, noDataDevices: 0 }),
      ],
    } }) });
    render(<ScoreDetailPage />);
    expect(await screen.findByTestId('security-score-no-data-av_health')).toHaveTextContent('7 devices sent no data');
    expect(screen.getByText('2/9')).toBeInTheDocument();
    const ports = screen.getByText('Open ports').closest('tr')!;
    expect(ports).toHaveTextContent('Not reported');
    expect(ports).toHaveTextContent('No data');
    expect(ports.querySelector('.bg-red-500')).toBeNull();
    expect(within(ports).queryByText('0%')).toBeNull();
    expect(screen.queryByTestId('security-score-no-data-firewall')).toBeNull();
    expect(screen.queryByText('From the API')).toBeNull();
  });

  it.each(FAULTS)('says the failure after %s and Retry shows the score', async (_name, fault) => {
    const routes: Record<string, Handler> = { '/security/score-breakdown': fault };
    serve(fetchWithAuth, routes);
    render(<ScoreDetailPage />);
    const retry = await screen.findByTestId('security-score-error-retry');
    expect(screen.queryByTestId('security-score-not-measured')).toBeNull();
    routes['/security/score-breakdown'] = score(4);
    retry.focus();
    fireEvent.click(retry);
    expect(await screen.findByText('82/100')).toBeInTheDocument();
    await waitFor(() => expect(document.body).not.toHaveFocus());
  });
});

describe('Security trends', () => {
  const trend = (points: unknown[], current: number) => () => answer({ data: { period: '30d', dataPoints: points, summary: { current, previous: 0, change: current, trend: points.length ? 'improving' : 'stable' } } });
  const point = { timestamp: '2026-12-01', overall: 71 };

  it('says that there are no points yet, without a score or a trend, and another period can be read', async () => {
    serve(fetchWithAuth, { '/security/trends?period=90d': trend([point], 71), '/security/trends': trend([], 0) });
    render(<TrendsPage />);
    expect(await screen.findByTestId('security-trends-not-measured')).toHaveTextContent('No device was measured in this period');
    for (const text of ['0', '+0', 'stable']) expect(screen.queryByText(text)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /90 days/i }));
    expect(await screen.findByTestId('security-trends-current-score')).toHaveTextContent('71');
    expect(screen.getByText('Improving')).toBeInTheDocument();
  });

  it.each(FAULTS)('never shows the numbers of another period after %s', async (_name, fault) => {
    const routes: Record<string, Handler> = { '/security/trends?period=90d': fault, '/security/trends': trend([point], 71) };
    serve(fetchWithAuth, routes);
    render(<TrendsPage />);
    await screen.findByTestId('security-trends-current-score');
    fireEvent.click(screen.getByRole('button', { name: /90 days/i }));
    const retry = await screen.findByTestId('security-trends-error-retry');
    expect(screen.queryByTestId('security-trends-current-score')).toBeNull();
    routes['/security/trends?period=90d'] = trend([point], 64);
    fireEvent.click(retry);
    expect(await screen.findByTestId('security-trends-current-score')).toHaveTextContent('64');
  });

  it('drops an answer that comes after the period changed', async () => {
    const slow = deferred<Response>();
    serve(fetchWithAuth, { '/security/trends?period=30d': () => slow.promise, '/security/trends': trend([point], 64) });
    render(<TrendsPage />);
    fireEvent.click(await screen.findByRole('button', { name: /90 days/i }));
    await screen.findByTestId('security-trends-current-score');
    slow.resolve(trend([point], 11)());
    await settle();
    expect(screen.getByTestId('security-trends-current-score')).toHaveTextContent('64');
  });
});
