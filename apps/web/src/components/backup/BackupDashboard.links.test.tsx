import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BACKUP_STATUS_BUCKET_MEMBERS } from '@breeze/shared';

import BackupDashboard from './BackupDashboard';
import { NO_HEALTH_FILTERS, healthFiltersOfHash } from './backupHealthAddress';
import { fetchWithAuth } from '../../stores/auth';
import { useFeaturesStore } from '../../stores/featuresStore';

// The links of the overview, with the lists that they open.

// The tab strip shows as many tabs as fit; jsdom has no widths of its own.
Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, value: 4000 });

const scope = { ready: true, status: 'resolved', scope: 'org', orgId: 'org-1', org: null, error: null };
vi.mock('@/hooks/useOrgScope', () => ({ useOrgScope: () => scope, getOrgScope: () => scope }));
const scrollWithinNearest = vi.hoisted(() => vi.fn(() => true));
vi.mock('@/lib/scrollWithin', async (original) => ({ ...(await original<object>()), scrollWithinNearest }));
vi.mock('../../stores/auth', () => {
  const state = { user: { id: 'u1', permissions: [{ resource: '*', action: '*' }] } };
  return {
    registerOrgIdProvider: vi.fn(),
    fetchWithAuth: vi.fn(),
    useAuthStore: Object.assign((select: (s: typeof state) => unknown) => select(state), { getState: () => state, subscribe: () => () => {} }),
  };
});

const fetchMock = vi.mocked(fetchWithAuth);
const json = (body: unknown) => new Response(JSON.stringify(body));
const job = (n: number) => ({
  id: `job-${n}`, type: 'scheduled', deviceId: `d-${n}`, deviceName: `PC-${n}`, configName: 'Nightly', status: 'completed',
  startedAt: '2026-02-01T00:00:00.000Z', completedAt: '2026-02-01T00:10:00.000Z', createdAt: new Date(Date.UTC(2026, 1, 1, 0, n)).toISOString(), errorCount: 0,
});
// The list begins with the newest, so job 0 stands on its last page.
const JOBS = Array.from({ length: 120 }, (_, n) => job(119 - n));
let overview: Record<string, unknown>;
const healthReads = () => fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith('/backup/health/devices'))
  .map((url) => new URL(url, 'http://x').searchParams);

/** A click with Ctrl, and whether the page left it to the browser. jsdom would follow the link here, a moment later. */
const ctrlClickIsTheBrowsers = (link: HTMLElement): boolean => {
  let left = false;
  window.addEventListener('click', (event) => { left = !event.defaultPrevented; event.preventDefault(); }, { once: true });
  fireEvent.click(link, { ctrlKey: true });
  return left;
};

beforeEach(() => {
  vi.clearAllMocks();
  window.location.hash = '';
  useFeaturesStore.setState({ loaded: true, configOk: true, previewFeatures: [] });
  overview = {};
  fetchMock.mockImplementation(async (input) => {
    const { pathname } = new URL(String(input), 'http://x');
    if (pathname === '/backup/dashboard') return json({ data: overview });
    if (pathname === '/backup/health/devices') return json({ data: { rows: [], summary: null, nextCursor: null, barFilters: true } });
    if (pathname === '/backup/jobs') return json({ data: JOBS });
    const found = JOBS.find(({ id }) => pathname === `/backup/jobs/${id}`);
    return json(found ?? { data: { points: [] } });
  });
});

describe('a recent job', () => {
  const link = () => screen.findByRole('link', { name: 'Nightly: open the backup job of PC-0' });

  it('opens from its name, also when it is not on the first page of the list', async () => {
    overview = { recentJobs: [job(0)] };
    render(<BackupDashboard />);
    expect(await link()).toHaveAttribute('href', '#overview&job=job-0');
    fireEvent.click(await link());
    expect(await screen.findByTestId('backup-job-details')).toHaveTextContent('PC-0');
    expect(screen.queryByTestId('backup-jobs-table-row-job-0')).toBeNull();
  });

  it('leaves the filter of the health list as it is', async () => {
    window.location.hash = '#overview&health.state=critical';
    overview = { recentJobs: [job(0)] };
    render(<BackupDashboard />);
    fireEvent.click(await link());
    expect(healthFiltersOfHash(window.location.hash).health).toBe('critical');
    expect(window.location.hash).toContain('job=job-0');
    expect(await screen.findByTestId('backup-job-details')).toHaveTextContent('PC-0');
  });

  it('can be opened in a new tab: a click with Ctrl stays with the browser', async () => {
    overview = { recentJobs: [job(0)] };
    render(<BackupDashboard />);
    expect(ctrlClickIsTheBrowsers(await link())).toBe(true);
    expect(window.location.hash).not.toContain('job=');
  });

  it('without the name of a configuration still has a link', async () => {
    overview = { recentJobs: [{ ...job(0), configName: null }] };
    render(<BackupDashboard />);
    const details = await screen.findByRole('link', { name: 'View details: open the backup job of PC-0' });
    expect(details).toHaveTextContent('View details');
    expect(details).toHaveAttribute('href', '#overview&job=job-0');
  });
});

describe('a cut list of alerts', () => {
  const name = 'See all backups with the status Unsuccessful or Completed with errors';
  const statuses = [...BACKUP_STATUS_BUCKET_MEMBERS.unsuccessful, ...BACKUP_STATUS_BUCKET_MEMBERS.completed_with_errors];
  const cut = { attentionItems: [{ id: 'a', title: 'Alpha failed' }], attentionTotal: 27 };

  it('leads to the backups that the link names, and brings them into view', async () => {
    overview = cut;
    window.location.hash = '#overview&health.search=pc&health.page=2';
    render(<BackupDashboard />);
    const link = within(await screen.findByTestId('backup-attention-shown')).getByRole('link', { name });
    expect(healthFiltersOfHash(link.getAttribute('href')!)).toEqual({ ...NO_HEALTH_FILTERS, lastStatus: statuses });
    fireEvent.click(link);
    // The search that was typed above would leave some of them out.
    expect(healthFiltersOfHash(window.location.hash)).toEqual({ ...NO_HEALTH_FILTERS, lastStatus: statuses });
    expect(window.location.hash).not.toContain('health.page');
    await waitFor(() => expect(healthReads().at(-1)!.get('lastStatus')).toBe(statuses.join(',')));
    expect(healthReads().at(-1)!.get('search')).toBeNull();
    // The filters stand right above the rows; the heading and the bars come before them.
    const list = screen.getByTestId('backup-health-filters');
    expect(scrollWithinNearest).toHaveBeenCalledWith(list, { block: 'start' });
    expect(list).toHaveFocus();
  });

  it('a click with Ctrl moves nothing here', async () => {
    overview = cut;
    render(<BackupDashboard />);
    expect(ctrlClickIsTheBrowsers(await screen.findByRole('link', { name }))).toBe(true);
    expect(window.location.hash).not.toContain('lastStatus');
    expect(scrollWithinNearest).not.toHaveBeenCalled();
  });

  it('a complete list has no such link', async () => {
    overview = { ...cut, attentionTotal: 1 };
    render(<BackupDashboard />);
    await screen.findByText('Alpha failed');
    expect(screen.queryByRole('link', { name })).toBeNull();
  });
});
