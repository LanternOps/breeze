import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

import PatchJobsList from './PatchJobsList';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { replaceUrl } from '@/lib/replaceUrl';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
}));

const fetchMock = vi.mocked(fetchWithAuth);

const makeJsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as Response;

/** What the list writes about itself into the address: its page size. */
const table = async () => within(await screen.findByTestId('patch-jobs-table'));
const jobRequests = () => fetchMock.mock.calls.map(([url]) => String(url));

const JOB_1 = {
  id: 'job-1',
  name: 'AI-initiated patch install',
  status: 'completed',
  scheduledAt: '2026-09-01T10:00:00.000Z',
  startedAt: '2026-09-01T10:01:00.000Z',
  completedAt: '2026-09-01T10:05:00.000Z',
  devicesTotal: 3,
  devicesCompleted: 3,
  devicesFailed: 0,
  createdByName: 'Ada Lovelace',
};

const JOB_2 = {
  id: 'job-2',
  name: 'Monthly ring rollout',
  status: 'failed',
  scheduledAt: '2026-09-02T10:00:00.000Z',
  startedAt: '2026-09-02T10:01:00.000Z',
  completedAt: null,
  devicesTotal: 5,
  devicesCompleted: 2,
  devicesFailed: 1,
  createdByName: null,
};

beforeEach(() => {
  window.history.replaceState({}, '', '/patches#jobs');
  // The list writes its page size once it knows whose settings it uses.
  useAuthStore.setState({ user: { id: 'u1' } as never, preferencesUnread: false });
  useOrgStore.setState({ currentOrgId: 'org-1', allOrgs: false, organizationsLoaded: true, organizations: [{ id: 'org-1', name: 'Acme Corp' }] } as never);
});

describe('PatchJobsList', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('names and links the organization of each job with all organizations selected', async () => {
    useOrgStore.setState({ currentOrgId: null, allOrgs: true } as never);
    fetchMock.mockResolvedValue(makeJsonResponse({
      data: [{ ...JOB_1, orgId: 'org-1' }, { ...JOB_2, orgId: 'org-gone' }], pagination: { total: 2 },
    }));
    const onSelectJob = vi.fn();
    render(<PatchJobsList onSelectJob={onSelectJob} />);

    const table = within(await screen.findByTestId('patch-jobs-table'));
    expect(table.getByRole('columnheader', { name: /^Organization/ })).toBeInTheDocument();
    const link = table.getByRole('link', { name: 'Acme Corp' });
    expect(link).toHaveAttribute('href', '/organizations/org-1');
    fireEvent.click(link);
    expect(onSelectJob).not.toHaveBeenCalled();
    expect(within(table.getByTestId('patch-jobs-table-row-job-2')).getByText('Unknown organization')).toBeInTheDocument();
    expect(within(screen.getByTestId('patch-jobs-cards')).getByRole('link', { name: 'Acme Corp' })).toBeInTheDocument();
  });

  it('names the organizations as soon as a job is of another one than the selected', async () => {
    useOrgStore.setState({ organizations: [{ id: 'org-1', name: 'Acme Corp' }, { id: 'org-2', name: 'Birch Ltd' }] } as never);
    fetchMock.mockResolvedValue(makeJsonResponse({
      data: [{ ...JOB_1, orgId: 'org-1' }, { ...JOB_2, orgId: 'org-2' }], pagination: { total: 2 },
    }));
    render(<PatchJobsList onSelectJob={vi.fn()} />);
    const table = within(await screen.findByTestId('patch-jobs-table'));
    expect(within(table.getByTestId('patch-jobs-table-row-job-1')).getByText('Acme Corp')).toBeInTheDocument();
    expect(within(table.getByTestId('patch-jobs-table-row-job-2')).getByText('Birch Ltd')).toBeInTheDocument();
    expect(within(screen.getByTestId('patch-jobs-cards')).getByText('Birch Ltd')).toBeInTheDocument();
  });

  it('has no organization column while every job is of the selected organization', async () => {
    fetchMock.mockResolvedValue(makeJsonResponse({ data: [{ ...JOB_1, orgId: 'org-1' }], pagination: { total: 1 } }));
    render(<PatchJobsList onSelectJob={vi.fn()} />);
    await screen.findByTestId('patch-jobs-table');
    expect((await table()).queryByText('Organization')).toBeNull();
  });

  it('keeps its page in the address, and reads only that page after a reload', async () => {
    fetchMock.mockImplementation(async (url) => makeJsonResponse({
      data: [String(url).includes('page=2&') ? JOB_2 : JOB_1], pagination: { total: 60 },
    }));
    const first = render(<PatchJobsList onSelectJob={vi.fn()} />);
    await screen.findByTestId('patch-jobs-table-row-job-1');
    fireEvent.click(screen.getByTestId('patch-jobs-pager-next'));
    await screen.findByTestId('patch-jobs-table-row-job-2');
    expect(window.location.hash).toBe('#jobs&jobs.page=2&jobs.size=50');

    first.unmount();
    fetchMock.mockClear();
    render(<PatchJobsList onSelectJob={vi.fn()} />);
    await screen.findByTestId('patch-jobs-table-row-job-2');
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['/patches/jobs?page=2&limit=50']);
  });

  it('opens a job by a link on its name, on its card too, and the page keeps the list as it is', async () => {
    fetchMock.mockResolvedValue(makeJsonResponse({ data: [JOB_1], pagination: { total: 1 } }));
    const onSelectJob = vi.fn();
    render(<PatchJobsList onSelectJob={onSelectJob} />);
    await table();
    const before = window.location.hash;
    for (const place of ['patch-jobs-table', 'patch-jobs-cards']) {
      onSelectJob.mockClear();
      const link = within(screen.getByTestId(place)).getByRole('link', { name: 'AI-initiated patch install' });
      // For a new tab: the job over the list.
      expect(link).toHaveAttribute('href', '#jobs&job=job-1');
      fireEvent.click(link);
      expect(onSelectJob.mock.calls).toEqual([['job-1']]);
      expect(window.location.hash).toBe(before);
      // The browser opens that one in a new tab; jsdom would follow it here.
      window.addEventListener('click', (event) => event.preventDefault(), { once: true });
      fireEvent.click(link, { ctrlKey: true });
      expect(onSelectJob).toHaveBeenCalledTimes(1);
    }
  });

  it('a link from before the list had a page size opens the same 25 jobs', async () => {
    window.history.replaceState({}, '', '/patches#jobs&jobs.page=2');
    fetchMock.mockResolvedValue(makeJsonResponse({ data: [JOB_2], pagination: { total: 30 } }));
    render(<PatchJobsList onSelectJob={vi.fn()} />);
    await table();
    expect(jobRequests()).toEqual(['/patches/jobs?page=2&limit=25']);
  });

  it('such a link pasted into the open page does the same', async () => {
    fetchMock.mockResolvedValue(makeJsonResponse({ data: [JOB_2], pagination: { total: 60 } }));
    render(<PatchJobsList onSelectJob={vi.fn()} />);
    await table();
    window.location.hash = '#jobs&jobs.page=2';
    await waitFor(() => expect(jobRequests()).toHaveLength(2));
    expect(jobRequests().at(-1)).toBe('/patches/jobs?page=2&limit=25');
  });

  it('asks the server for one status, and keeps it in the address', async () => {
    fetchMock.mockImplementation(async (url) => makeJsonResponse(String(url).includes('status=failed')
      ? { data: [JOB_2], pagination: { total: 1 } } : { data: [JOB_1, JOB_2], pagination: { total: 2 } }));
    render(<PatchJobsList onSelectJob={vi.fn()} />);
    await table();
    fireEvent.click(screen.getByRole('button', { name: 'Failed' }));
    await waitFor(() => expect(screen.queryByTestId('patch-jobs-table-row-job-1')).toBeNull());
    expect(jobRequests().at(-1)).toBe('/patches/jobs?page=1&limit=50&status=failed');
    expect(window.location.hash).toContain('jobs.filters=');
  });

  it('a status without a job is not "no jobs yet"', async () => {
    fetchMock.mockImplementation(async (url) => makeJsonResponse(String(url).includes('status=')
      ? { data: [], pagination: { total: 0 } } : { data: [JOB_1], pagination: { total: 1 } }));
    render(<PatchJobsList onSelectJob={vi.fn()} />);
    await table();
    fireEvent.click(screen.getByRole('button', { name: 'Failed' }));
    expect(await screen.findByTestId('patch-jobs-state-no-match')).toBeInTheDocument();
    expect(screen.queryByTestId('patch-jobs-empty')).toBeNull();
  });

  it('sorts by a heading on the server, from page one, and keeps the order and the open job in the address', async () => {
    window.history.replaceState({}, '', '/patches#jobs&jobs.page=2&jobs.size=50&job=job-9');
    fetchMock.mockImplementation(async (url) => makeJsonResponse({
      data: [JOB_1], pagination: { total: 60 }, ...(String(url).includes('sort=') ? { applied: {} } : {}),
    }));
    render(<PatchJobsList onSelectJob={vi.fn()} />);
    await table();
    for (const [id, key] of [['name', 'name'], ['status', 'status'], ['scheduled', 'scheduledAt'], ['completed', 'completedAt']]) {
      fireEvent.click(screen.getByTestId(`patch-jobs-table-sort-${id}`));
      await waitFor(() => expect(jobRequests().at(-1)).toBe(`/patches/jobs?page=1&limit=50&sort=${key}&order=asc`));
    }
    expect(window.location.hash).toContain('job=job-9');
    expect(window.location.hash).toMatch(/jobs\.sort=/);
    expect(window.location.hash).not.toContain('jobs.page');
    // The columns the server cannot sort by offer nothing.
    for (const id of ['devices', 'createdBy', 'started']) expect(screen.queryByTestId(`patch-jobs-table-sort-${id}`)).toBeNull();
    expect(screen.getByRole('button', { name: /columns/i })).toBeInTheDocument();
  });

  it('searches the names on the server, from page one, and keeps the search and the open job in the address', async () => {
    window.history.replaceState({}, '', '/patches#jobs&jobs.page=2&jobs.size=50&job=job-9');
    fetchMock.mockImplementation(async (url) => makeJsonResponse(String(url).includes('search=')
      ? { data: [], pagination: { total: 0 }, applied: {} } : { data: [JOB_1], pagination: { total: 60 } }));
    render(<PatchJobsList onSelectJob={vi.fn()} />);
    await table();
    fireEvent.change(screen.getByRole('textbox', { name: 'Search patch jobs by name' }), { target: { value: '50% ' } });
    expect(await screen.findByTestId('patch-jobs-state-no-match')).toBeInTheDocument();
    expect(jobRequests().at(-1)).toBe('/patches/jobs?page=1&limit=50&search=50%25');
    expect(window.location.hash).toContain('jobs.q=50');
    expect(window.location.hash).toContain('job=job-9');
    expect(window.location.hash).not.toContain('jobs.page');
  });

  it('an order in the address that no server knows is not asked for', async () => {
    window.history.replaceState({}, '', '/patches#jobs&jobs.size=50&jobs.sort=devices');
    fetchMock.mockResolvedValue(makeJsonResponse({ data: [JOB_1], pagination: { total: 1 } }));
    render(<PatchJobsList onSelectJob={vi.fn()} />);
    await table();
    expect(jobRequests()).toEqual(['/patches/jobs?page=1&limit=50']);
  });

  it('an older server that ignored the order or the search does not pass its rows off as the answer', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    fetchMock.mockResolvedValue(makeJsonResponse({ data: [JOB_1], pagination: { total: 1 } }));
    render(<PatchJobsList onSelectJob={vi.fn()} />);
    await table();
    fireEvent.click(screen.getByTestId('patch-jobs-table-sort-name'));
    // The list goes back to the order the server has.
    await waitFor(() => expect(jobRequests().at(-1)).toBe('/patches/jobs?page=1&limit=50'));
    expect(jobRequests()).toHaveLength(3);
    await waitFor(() => expect(window.location.hash).not.toContain('jobs.sort'));
    fireEvent.change(screen.getByTestId('patch-jobs-filter-search'), { target: { value: 'ring' } });
    expect(await screen.findByTestId('patch-jobs-state-error')).toBeInTheDocument();
    vi.restoreAllMocks();
  });

  it('renders jobs returned by GET /patches/jobs', async () => {
    fetchMock.mockResolvedValue(
      makeJsonResponse({ data: [JOB_1, JOB_2], pagination: { page: 1, limit: 25, total: 2 } }),
    );

    render(<PatchJobsList onSelectJob={vi.fn()} />);

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/patches/jobs?page=1&limit=50', expect.anything()));

    const table = within(await screen.findByTestId('patch-jobs-table'));
    expect(await table.findByText('AI-initiated patch install')).toBeInTheDocument();
    expect(table.getByText('Monthly ring rollout')).toBeInTheDocument();
    // System-created job (no createdByName) falls back to the System label.
    expect(table.getByText('System')).toBeInTheDocument();
    // Ada Lovelace created the other job.
    expect(table.getByText('Ada Lovelace')).toBeInTheDocument();
  });

  it('shows the empty state when there are no jobs', async () => {
    fetchMock.mockResolvedValue(makeJsonResponse({ data: [], pagination: { page: 1, limit: 25, total: 0 } }));

    render(<PatchJobsList onSelectJob={vi.fn()} />);

    expect(await screen.findByTestId('patch-jobs-empty')).toBeInTheDocument();
  });

  it('paginates using page/limit query params', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/patches/jobs?page=1&limit=50') {
        return makeJsonResponse({ data: [JOB_1], pagination: { page: 1, limit: 25, total: 60 } });
      }
      if (url === '/patches/jobs?page=2&limit=50') {
        return makeJsonResponse({ data: [JOB_2], pagination: { page: 2, limit: 25, total: 60 } });
      }
      return makeJsonResponse({}, false, 404);
    });

    render(<PatchJobsList onSelectJob={vi.fn()} />);

    await within(await screen.findByTestId('patch-jobs-table')).findByText('AI-initiated patch install');
    fireEvent.click(screen.getByTestId('patch-jobs-pager-next'));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/patches/jobs?page=2&limit=50', expect.anything()));
    await within(screen.getByTestId('patch-jobs-table')).findByText('Monthly ring rollout');
  });

  it('shows a local date in place of the raw time in a job name', async () => {
    fetchMock.mockResolvedValue(makeJsonResponse({
      data: [{ ...JOB_1, name: 'Bulk patch install - 2026-12-24T07:44:33.467Z' }], pagination: { page: 1, limit: 25, total: 1 },
    }));
    render(<PatchJobsList onSelectJob={vi.fn()} />);
    const table = within(await screen.findByTestId('patch-jobs-table'));
    expect(table.getByText(`Bulk patch install - ${formatDateTime('2026-12-24T07:44:33.467Z')}`)).toBeInTheDocument();
    expect(screen.queryByText(/T07:44:33/)).toBeNull();
  });
});

describe('PatchJobsList reads that fail', () => {
  const FAULTS: [string, () => Promise<Response>][] = [
    ['a network error', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['a 500', () => Promise.resolve(makeJsonResponse({}, false, 500))],
    ['an answer without a list', () => Promise.resolve(makeJsonResponse({}))],
  ];
  beforeEach(() => { fetchMock.mockReset(); });

  it.each(FAULTS)('%s is not "no jobs", and Retry reads again', async (_name, fault) => {
    fetchMock.mockImplementation(fault);
    render(<PatchJobsList onSelectJob={vi.fn()} />);
    expect(await screen.findByTestId('patch-jobs-state-error')).toBeInTheDocument();
    expect(screen.queryByTestId('patch-jobs-empty')).toBeNull();
    fetchMock.mockResolvedValue(makeJsonResponse({ data: [JOB_1], pagination: { total: 1 } }));
    fireEvent.click(screen.getByTestId('patch-jobs-state-retry'));
    expect(await screen.findByTestId('patch-jobs-table-row-job-1')).toBeInTheDocument();
  });

  it('a refusal says that access is missing, without Retry', async () => {
    fetchMock.mockResolvedValue(makeJsonResponse({}, false, 403));
    render(<PatchJobsList onSelectJob={vi.fn()} />);
    expect(await screen.findByTestId('patch-jobs-state-forbidden')).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('a page that cannot be read shows no rows of another page, and Retry reads it again', async () => {
    fetchMock.mockImplementation(async (url) => (String(url).includes('page=1&')
      ? makeJsonResponse({ data: [JOB_1], pagination: { total: 60 } })
      : makeJsonResponse({}, false, 500)));
    render(<PatchJobsList onSelectJob={vi.fn()} />);
    await screen.findByTestId('patch-jobs-table-row-job-1');
    fireEvent.click(screen.getByTestId('patch-jobs-pager-next'));
    expect(await screen.findByTestId('patch-jobs-state-error')).toBeInTheDocument();
    expect(screen.queryByTestId('patch-jobs-table-row-job-1')).toBeNull();
    fetchMock.mockResolvedValue(makeJsonResponse({ data: [JOB_2], pagination: { total: 60 } }));
    fireEvent.click(screen.getByTestId('patch-jobs-state-retry'));
    expect(await screen.findByTestId('patch-jobs-table-row-job-2')).toBeInTheDocument();
  });

  it('a page that cannot be read is left with Back in the browser', async () => {
    fetchMock.mockImplementation(async (url) => (String(url).includes('page=1&')
      ? makeJsonResponse({ data: [JOB_1], pagination: { total: 60 } })
      : makeJsonResponse({}, false, 500)));
    render(<PatchJobsList onSelectJob={vi.fn()} />);
    await screen.findByTestId('patch-jobs-table-row-job-1');
    fireEvent.click(screen.getByTestId('patch-jobs-pager-next'));
    expect(await screen.findByTestId('patch-jobs-state-error')).toBeInTheDocument();
    window.history.replaceState({}, '', '/patches#jobs&jobs.size=50');
    fireEvent(window, new HashChangeEvent('hashchange'));
    expect(await screen.findByTestId('patch-jobs-table-row-job-1')).toBeInTheDocument();
  });

  it('goes to the last page when the list became shorter', async () => {
    let total = 60;
    fetchMock.mockImplementation(async (url) => makeJsonResponse(String(url).includes('page=1&')
      ? { data: [JOB_1], pagination: { total } } : { data: [], pagination: { total: (total = 1) } }));
    render(<PatchJobsList onSelectJob={vi.fn()} />);
    await screen.findByTestId('patch-jobs-table-row-job-1');
    fireEvent.click(screen.getByTestId('patch-jobs-pager-next'));
    await waitFor(() => expect(window.location.hash).toBe('#jobs&jobs.size=50'));
    expect(await screen.findByTestId('patch-jobs-table-row-job-1')).toBeInTheDocument();
    expect(screen.queryByTestId('patch-jobs-empty')).toBeNull();
  });
});

describe('the address of the jobs list', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockImplementation(async (url) => {
      const query = new URL(String(url), 'http://x').searchParams;
      const first = (Number(query.get('page')) - 1) * Number(query.get('limit'));
      return makeJsonResponse({ data: [{ ...JOB_1, id: `row-${first}` }], pagination: { total: 120 } });
    });
  });

  it.each(['hashchange', 'a write of the page'])('without a page size (%s), Next writes one that a reload reads the same way', async (how) => {
    window.history.replaceState({}, '', '/patches#jobs&job=11111111-1111-4111-8111-111111111111');
    const view = render(<PatchJobsList onSelectJob={vi.fn()} />);
    await screen.findByTestId('patch-jobs-table-row-row-0');
    act(() => {
      if (how === 'hashchange') {
        window.history.replaceState({}, '', '/patches#jobs');
        window.dispatchEvent(new HashChangeEvent('hashchange'));
      } else replaceUrl('/patches#jobs');
    });
    await waitFor(() => expect(window.location.hash).toBe('#jobs&jobs.size=50'));
    await screen.findByTestId('patch-jobs-table-row-row-0');
    fireEvent.click(screen.getByTestId('patch-jobs-pager-next'));
    await screen.findByTestId('patch-jobs-table-row-row-50');
    expect(window.location.hash).toContain('jobs.page=2');
    view.unmount();
    render(<PatchJobsList onSelectJob={vi.fn()} />);
    expect(await screen.findByTestId('patch-jobs-table-row-row-50')).toBeInTheDocument();
  });
});
