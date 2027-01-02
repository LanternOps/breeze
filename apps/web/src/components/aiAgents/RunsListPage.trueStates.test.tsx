import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector: (s: unknown) => unknown) =>
    selector({ currentOrgId: '0a000000-0000-4000-8000-000000000001', allOrgs: false, organizations: [], organizationsLoaded: true }),
}));
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => false }) }));

import RunsListPage from './RunsListPage';
import { fetchWithAuth } from '../../stores/auth';
import { addFilter } from './runFilterTestKit';

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 300, status, json: async () => payload }) as unknown as Response;

const run = (n: number, status = 'completed') => ({
  schemaVersion: 1, id: `run-${String(n).padStart(3, '0')}`, agentId: 'a0000000-0000-4000-8000-000000000001', agentName: 'Triage', orgId: '0a000000-0000-4000-8000-000000000001',
  orgName: 'Example Org', deviceId: 'd1', status, triggerKind: 'alert', profile: 'full', runVerdict: null,
  queuedAt: new Date(Date.UTC(2026, 7, 20, 0, n)).toISOString(), startedAt: new Date(Date.UTC(2026, 7, 20, 0, n)).toISOString(), finishedAt: null, costCents: 0,
  findingsToReview: 0, summaryExcerpt: null,
});

/** The server's runs. Paged newest first, filtered by status, read by id. */
let server: Array<ReturnType<typeof run>> = [];
function serve(url: string): Response {
  const parsed = new URL(url, 'http://local');
  if (parsed.pathname !== '/ai/agents/runs') return json({ data: [{ id: 'a0000000-0000-4000-8000-000000000001', name: 'Triage', kind: 'triage' }] });
  const q = parsed.searchParams;
  const ordered = [...server].sort((a, b) => b.id.localeCompare(a.id));
  const ids = q.get('ids')?.split(',');
  if (ids) return json({ data: ordered.filter((r) => ids.includes(r.id)), nextCursor: null });
  const cursor = q.get('cursor');
  const rows = ordered.filter((r) => (!q.get('status') || r.status === q.get('status')) && (!cursor || r.id < cursor));
  const page = rows.slice(0, 25);
  return json({ data: page, nextCursor: rows.length > 25 ? page[24]!.id : null });
}

const shownIds = () =>
  screen.getAllByTestId(/^runs-list-card-run-\d+$/).map((el) => el.getAttribute('data-testid')!.replace('runs-list-card-', ''));
const idsDown = (from: number, to: number) => Array.from({ length: from - to + 1 }, (_, i) => run(from - i).id);
const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const loadMore = async () => {
  fireEvent.click(screen.getByTestId('runs-list-load-more'));
  await tick(0);
};

describe('RunsListPage: the list keeps up with the server', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    window.history.pushState({}, '', '/'); // the filters live in the address
    fetchMock.mockReset();
    fetchMock.mockImplementation(async (url) => serve(String(url)));
    server = Array.from({ length: 60 }, (_, i) => run(i + 1));
  });
  afterEach(() => vi.useRealTimers());

  it('after new runs arrive, Load more goes on where the list ends and leaves none out', async () => {
    render(<RunsListPage />);
    await tick(0);
    expect(shownIds()).toEqual(idsDown(60, 36));
    server.push(run(61), run(62), run(63));
    await tick(30_000);
    expect(shownIds()).toEqual(idsDown(63, 39));
    await loadMore();
    expect(shownIds()).toEqual(idsDown(63, 14));
  });

  it('keeps the longer list when new runs arrive after Load more', async () => {
    render(<RunsListPage />);
    await tick(0);
    await loadMore();
    server.push(run(61));
    await tick(30_000);
    expect(shownIds()).toEqual(idsDown(61, 11));
    await loadMore();
    expect(shownIds()).toEqual(idsDown(61, 1));
  });

  it('starts again at the first page when more runs are new than a page holds', async () => {
    render(<RunsListPage />);
    await tick(0);
    await loadMore();
    server.push(...Array.from({ length: 40 }, (_, i) => run(61 + i)));
    await tick(30_000);
    expect(shownIds()).toEqual(idsDown(100, 76));
    await loadMore();
    expect(shownIds()).toEqual(idsDown(100, 51));
  });

  it('a live run past the first page takes its new status', async () => {
    server[9] = run(10, 'running');
    server[19] = run(20, 'running');
    render(<RunsListPage />);
    await tick(0);
    await loadMore();
    expect(screen.getByTestId('runs-list-card-run-020')).toHaveTextContent('Running');
    server[19] = run(20, 'failed');
    await tick(10_000);
    // Only the first page is polled by position; run 20 is on the second.
    expect(screen.getByTestId('runs-list-card-run-020')).toHaveTextContent(/failed/i);
  });

  it('under a status filter, a run that moved on does not stay "Running"', async () => {
    server = Array.from({ length: 30 }, (_, i) => run(i + 1, 'running'));
    render(<RunsListPage />);
    await tick(0);
    addFilter('status', 'running');
    await tick(0);
    server[29] = run(30, 'completed');
    await tick(10_000);
    expect(shownIds()).toEqual(idsDown(29, 5));

    await loadMore();
    server[1] = run(2, 'completed');
    await tick(10_000);
    expect(screen.getByTestId('runs-list-card-run-002')).toHaveTextContent('Completed');
  });

  it('a poll does not throw away a Load more under way', async () => {
    server[59] = run(60, 'running');
    render(<RunsListPage />);
    await tick(0);
    let release: () => void = () => {};
    fetchMock.mockImplementationOnce((url) => new Promise((resolve) => { release = () => resolve(serve(String(url))); }));
    fireEvent.click(screen.getByTestId('runs-list-load-more'));
    await tick(10_000);
    await act(async () => release());
    expect(shownIds()).toEqual(idsDown(60, 11));
  });

  it('takes away a live run the server no longer sends', async () => {
    server[19] = run(20, 'running');
    render(<RunsListPage />);
    await tick(0);
    await loadMore();
    server = server.filter((r) => r.id !== 'run-020');
    await tick(10_000);
    expect(shownIds()).toEqual(idsDown(60, 11).filter((id) => id !== 'run-020'));
  });

  it('new runs appear also when the live ones cannot be read again', async () => {
    server[19] = run(20, 'running');
    render(<RunsListPage />);
    await tick(0);
    await loadMore();
    server.push(run(61));
    fetchMock.mockImplementation(async (url) => (String(url).includes('ids=') ? json({}, 500) : serve(String(url))));
    await tick(10_000);
    expect(shownIds()).toEqual(idsDown(61, 11));
  });
});
