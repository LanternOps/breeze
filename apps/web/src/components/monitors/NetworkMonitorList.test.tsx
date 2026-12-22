import '@/lib/i18n';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchWithAuth } from '../../stores/auth';
import NetworkMonitorList from './NetworkMonitorList';
vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));
vi.mock('../../stores/orgStore', () => ({ useOrgStore: () => ({ currentOrgId: 'org-1' }) }));
const banner = vi.hoisted(() => ({ onConverted: () => {} }));
vi.mock('./NetworkCheckConversionBanner', () => ({
  default: ({ onConverted }: { onConverted: () => void }) => {
    banner.onConverted = onConverted;
    return <div data-testid="conversion-banner" />;
  },
}));
const json = (data: unknown) => new Response(JSON.stringify(data));
const row = (over = {}) => ({ id: 'nm-1', orgId: 'org-1', assetId: null, name: 'Gateway', monitorType: 'icmp_ping', target: '10.0.0.1', config: {}, pollingInterval: 60, timeout: 5, isActive: true, lastChecked: null, lastStatus: 'unknown', lastResponseMs: null, lastError: null, consecutiveFailures: 0, managedByMonitorId: null, retiredAt: null, createdAt: '', updatedAt: '', ...over });

beforeEach(() => vi.clearAllMocks());
describe('NetworkMonitorList read-only results', () => {
  it('links managed checks to monitors and removes delete and legacy create', async () => {
    vi.mocked(fetchWithAuth).mockImplementation(async () => json({ data: [row({ managedByMonitorId: 'def-1' })] }));
    render(<NetworkMonitorList />);
    expect(await screen.findByTestId('network-check-open-monitor')).toHaveAttribute('href', '/alerts/monitors/def-1');
    expect(screen.queryByTitle(/delete monitor/i)).toBeNull();
    expect(screen.queryByText(/add monitor/i)).toBeNull();
  });
  it('marks unconverted checks and renders the conversion banner', async () => {
    vi.mocked(fetchWithAuth).mockImplementation(async () => json({ data: [row()] }));
    render(<NetworkMonitorList />);
    expect(await screen.findByTestId('network-check-not-converted')).toBeInTheDocument();
    expect(screen.getByTestId('conversion-banner')).toBeInTheDocument();
  });
  it('keeps history mounted while results load and when results are empty', async () => {
    vi.mocked(fetchWithAuth).mockImplementation(async () => json({ data: [] }));
    render(<NetworkMonitorList />);
    expect(screen.getByTestId('conversion-banner')).toBeInTheDocument();
    await screen.findByText(/No network/i);
    expect(screen.getByTestId('conversion-banner')).toBeInTheDocument();
  });
  it('the refresh after Run check reads the list as it is by then, not the site it was started under (#14512)', async () => {
    vi.mocked(fetchWithAuth).mockImplementation(async () => json({ data: [row()] }));
    const { rerender } = render(<NetworkMonitorList siteId="site-1" />);
    await screen.findByText('Gateway');
    vi.useFakeTimers();
    try {
      await act(async () => { fireEvent.click(screen.getByTitle('Run check now')); });
      await act(async () => { rerender(<NetworkMonitorList />); });
      vi.mocked(fetchWithAuth).mockClear();
      await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    } finally {
      vi.useRealTimers();
    }
    expect(vi.mocked(fetchWithAuth).mock.calls.map(([url]) => url)).toEqual(['/monitors?orgId=org-1']);
  });
  it('offers no conversion under a site filter: it covers the whole organization (#14512)', async () => {
    vi.mocked(fetchWithAuth).mockImplementation(async () => json({ data: [row()] }));
    const { rerender } = render(<NetworkMonitorList siteId="site-1" />);
    await screen.findByText('Gateway');
    expect(screen.queryByTestId('conversion-banner')).toBeNull();
    await act(async () => { rerender(<NetworkMonitorList />); });
    expect(screen.getByTestId('conversion-banner')).toBeInTheDocument();
  });
  it('a conversion that finishes after a site filter was set refreshes the list of that site (#14512)', async () => {
    vi.mocked(fetchWithAuth).mockImplementation(async () => json({ data: [row()] }));
    const { rerender } = render(<NetworkMonitorList />);
    await screen.findByText('Gateway');
    const startedWithoutSite = banner.onConverted;
    await act(async () => { rerender(<NetworkMonitorList siteId="site-1" />); });
    vi.mocked(fetchWithAuth).mockClear();
    await act(async () => startedWithoutSite());
    expect(vi.mocked(fetchWithAuth).mock.calls.map(([url]) => url)).toEqual(['/monitors?orgId=org-1&siteId=site-1']);
  });
  it('under a site, blames the other filters when one is set (#14512)', async () => {
    vi.mocked(fetchWithAuth).mockImplementation(async () => json({ data: [] }));
    render(<NetworkMonitorList siteId="site-1" />);
    expect(await screen.findByTestId('network-monitors-site-empty')).toHaveTextContent('No network checks to show at this site');
    expect(screen.getByTestId('network-monitors-site-empty')).toHaveTextContent(/all organizations.*neither a site nor an asset/);
    fireEvent.change(screen.getAllByRole('combobox')[1]!, { target: { value: 'offline' } });
    expect(await screen.findByText('No network checks at this site match the other filters')).toBeInTheDocument();
  });
});

describe('NetworkMonitorList — a read that failed', () => {
  const failing = (status = 500) => vi.mocked(fetchWithAuth).mockImplementation(async () => new Response('{}', { status }));
  const answering = (rows: unknown[] = [row()]) => vi.mocked(fetchWithAuth).mockImplementation(async () => json({ data: rows }));

  it('says so in place of the list, keeps the conversion banner, and reads again on Retry', async () => {
    failing();
    render(<NetworkMonitorList />);
    const state = await screen.findByTestId('network-monitors-load-error');
    expect(screen.queryByText(/No network checks/i)).toBeNull();
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.getByTestId('conversion-banner')).toBeInTheDocument();
    answering();
    fireEvent.click(within(state).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Gateway')).toBeInTheDocument();
    expect(screen.queryByTestId('network-monitors-load-error')).toBeNull();
  });
  it('a refusal offers no Retry', async () => {
    failing(403);
    render(<NetworkMonitorList />);
    const state = await screen.findByTestId('network-monitors-load-error');
    expect(within(state).queryByRole('button', { name: 'Retry' })).toBeNull();
  });
  it('a failed refresh keeps the rows below the failure', async () => {
    answering();
    render(<NetworkMonitorList />);
    await screen.findByText('Gateway');
    failing();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByTestId('network-monitors-load-error')).toBeInTheDocument();
    expect(screen.getByText('Gateway')).toBeInTheDocument();
  });
  it('a failed read under another filter does not leave the rows of the first', async () => {
    answering();
    render(<NetworkMonitorList />);
    await screen.findByText('Gateway');
    failing();
    fireEvent.change(screen.getAllByRole('combobox')[1]!, { target: { value: 'offline' } });
    expect(await screen.findByTestId('network-monitors-load-error')).toBeInTheDocument();
    expect(screen.queryByText('Gateway')).toBeNull();
  });
});
