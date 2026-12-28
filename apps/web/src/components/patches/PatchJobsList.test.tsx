import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

import PatchJobsList from './PatchJobsList';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { fetchWithAuth } from '../../stores/auth';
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
    expect(table.getByRole('columnheader', { name: 'Organization' })).toBeInTheDocument();
    const link = table.getByRole('link', { name: 'Acme Corp' });
    expect(link).toHaveAttribute('href', '/organizations/org-1');
    fireEvent.click(link);
    expect(onSelectJob).not.toHaveBeenCalled();
    expect(within(table.getByTestId('patch-job-row-job-2')).getByText('Unknown organization')).toBeInTheDocument();
    expect(within(screen.getByTestId('responsive-table-cards')).getByRole('link', { name: 'Acme Corp' })).toBeInTheDocument();
  });

  it('names the organizations as soon as a job is of another one than the selected', async () => {
    useOrgStore.setState({ organizations: [{ id: 'org-1', name: 'Acme Corp' }, { id: 'org-2', name: 'Birch Ltd' }] } as never);
    fetchMock.mockResolvedValue(makeJsonResponse({
      data: [{ ...JOB_1, orgId: 'org-1' }, { ...JOB_2, orgId: 'org-2' }], pagination: { total: 2 },
    }));
    render(<PatchJobsList onSelectJob={vi.fn()} />);
    const table = within(await screen.findByTestId('patch-jobs-table'));
    expect(within(table.getByTestId('patch-job-row-job-1')).getByText('Acme Corp')).toBeInTheDocument();
    expect(within(table.getByTestId('patch-job-row-job-2')).getByText('Birch Ltd')).toBeInTheDocument();
    expect(within(screen.getByTestId('responsive-table-cards')).getByText('Birch Ltd')).toBeInTheDocument();
  });

  it('has no organization column while every job is of the selected organization', async () => {
    fetchMock.mockResolvedValue(makeJsonResponse({ data: [{ ...JOB_1, orgId: 'org-1' }], pagination: { total: 1 } }));
    render(<PatchJobsList onSelectJob={vi.fn()} />);
    await screen.findByTestId('patch-jobs-table');
    expect(screen.queryByText('Organization')).toBeNull();
  });

  it('keeps its page in the address, and reads only that page after a reload', async () => {
    fetchMock.mockImplementation(async (url) => makeJsonResponse({
      data: [String(url).includes('page=2&') ? JOB_2 : JOB_1], pagination: { total: 30 },
    }));
    const first = render(<PatchJobsList onSelectJob={vi.fn()} />);
    await screen.findByTestId('patch-job-row-job-1');
    fireEvent.click(screen.getByTestId('patch-jobs-next-page'));
    await screen.findByTestId('patch-job-row-job-2');
    expect(window.location.hash).toBe('#jobs&jobs.page=2');

    first.unmount();
    fetchMock.mockClear();
    render(<PatchJobsList onSelectJob={vi.fn()} />);
    await screen.findByTestId('patch-job-row-job-2');
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['/patches/jobs?page=2&limit=25']);
  });

  it('opens a job by a link on its name, on its card too, and keeps the page', async () => {
    window.history.replaceState({}, '', '/patches#jobs&jobs.page=2');
    fetchMock.mockResolvedValue(makeJsonResponse({ data: [JOB_1], pagination: { total: 30 } }));
    const onSelectJob = vi.fn();
    render(<PatchJobsList onSelectJob={onSelectJob} />);

    const table = await screen.findByTestId('patch-jobs-table');
    for (const place of [table, screen.getByTestId('responsive-table-cards')]) {
      window.history.replaceState({}, '', '/patches#jobs&jobs.page=2');
      const link = within(place).getByRole('link', { name: 'AI-initiated patch install' });
      expect(link).toHaveAttribute('href', '#jobs&jobs.page=2&job=job-1');
      fireEvent.click(link);
      expect(window.location.hash).toBe('#jobs&jobs.page=2&job=job-1');
    }
    // The link writes the address by itself: the row must not add a second step to go back through.
    expect(onSelectJob).not.toHaveBeenCalled();
  });

  it('renders jobs returned by GET /patches/jobs', async () => {
    fetchMock.mockResolvedValue(
      makeJsonResponse({ data: [JOB_1, JOB_2], pagination: { page: 1, limit: 25, total: 2 } }),
    );

    render(<PatchJobsList onSelectJob={vi.fn()} />);

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/patches/jobs?page=1&limit=25'));

    const table = within(screen.getByTestId('patch-jobs-table'));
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

  it('calls onSelectJob when a row is clicked', async () => {
    fetchMock.mockResolvedValue(
      makeJsonResponse({ data: [JOB_1], pagination: { page: 1, limit: 25, total: 1 } }),
    );
    const onSelectJob = vi.fn();

    render(<PatchJobsList onSelectJob={onSelectJob} />);

    fireEvent.click(await screen.findByTestId('patch-job-row-job-1'));
    expect(onSelectJob).toHaveBeenCalledWith('job-1');
  });

  it('paginates using page/limit query params', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/patches/jobs?page=1&limit=25') {
        return makeJsonResponse({ data: [JOB_1], pagination: { page: 1, limit: 25, total: 30 } });
      }
      if (url === '/patches/jobs?page=2&limit=25') {
        return makeJsonResponse({ data: [JOB_2], pagination: { page: 2, limit: 25, total: 30 } });
      }
      return makeJsonResponse({}, false, 404);
    });

    render(<PatchJobsList onSelectJob={vi.fn()} />);

    await within(await screen.findByTestId('responsive-table-desktop')).findByText('AI-initiated patch install');
    fireEvent.click(screen.getByTestId('patch-jobs-next-page'));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/patches/jobs?page=2&limit=25'));
    await within(screen.getByTestId('responsive-table-desktop')).findByText('Monthly ring rollout');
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
    expect(await screen.findByTestId('patch-jobs-error')).toBeInTheDocument();
    expect(screen.queryByTestId('patch-jobs-empty')).toBeNull();
    fetchMock.mockResolvedValue(makeJsonResponse({ data: [JOB_1], pagination: { total: 1 } }));
    fireEvent.click(screen.getByTestId('patch-jobs-error-retry'));
    expect(await screen.findByTestId('patch-job-row-job-1')).toBeInTheDocument();
  });

  it('a refusal says that access is missing, without Retry', async () => {
    fetchMock.mockResolvedValue(makeJsonResponse({}, false, 403));
    render(<PatchJobsList onSelectJob={vi.fn()} />);
    expect(await screen.findByTestId('patch-jobs-denied')).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('a page that cannot be read shows no rows of another page, and the pager leads back', async () => {
    fetchMock.mockImplementation(async (url) => (String(url).includes('page=1&')
      ? makeJsonResponse({ data: [JOB_1], pagination: { total: 30 } })
      : makeJsonResponse({}, false, 500)));
    render(<PatchJobsList onSelectJob={vi.fn()} />);
    await screen.findByTestId('patch-job-row-job-1');
    fireEvent.click(screen.getByTestId('patch-jobs-next-page'));
    expect(await screen.findByTestId('patch-jobs-error')).toBeInTheDocument();
    expect(screen.queryByTestId('patch-job-row-job-1')).toBeNull();
    fireEvent.click(screen.getByTestId('patch-jobs-prev-page'));
    expect(await screen.findByTestId('patch-job-row-job-1')).toBeInTheDocument();
  });

  it('goes to the last page when the list became shorter', async () => {
    let total = 30;
    fetchMock.mockImplementation(async (url) => makeJsonResponse(String(url).includes('page=1&')
      ? { data: [JOB_1], pagination: { total } } : { data: [], pagination: { total: (total = 1) } }));
    render(<PatchJobsList onSelectJob={vi.fn()} />);
    await screen.findByTestId('patch-job-row-job-1');
    fireEvent.click(screen.getByTestId('patch-jobs-next-page'));
    await waitFor(() => expect(fetchMock.mock.calls.filter(([url]) => String(url).includes('page=1&'))).toHaveLength(2));
    expect(await screen.findByTestId('patch-job-row-job-1')).toBeInTheDocument();
    expect(screen.queryByTestId('patch-jobs-empty')).toBeNull();
  });
});
