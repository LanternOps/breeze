import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
  handleSessionExpired: vi.fn(),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('./AutomationRunHistory', () => ({
  default: ({ automationName }: { automationName: string }) => <div data-testid="history">{automationName}</div>,
}));

import AutomationsPage from './AutomationsPage';
import { fetchWithAuth } from '../../stores/auth';

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, json: async () => payload }) as unknown as Response;
const job = (n: number, over: Record<string, unknown> = {}) => ({
  id: `job-${n}`, name: `Job ${n}`, orgId: 'org-1', enabled: true, trigger: { type: 'manual' },
  createdAt: '2026-09-01T00:00:00.000Z', updatedAt: '2026-09-01T00:00:00.000Z', ...over,
});
const jobs = (n: number) => Array.from({ length: n }, (_, i) => job(i + 1));

let list: ReturnType<typeof jobs>;
/** What a page waits for, by page number; a status other than 200 fails it. */
let gate: Record<number, Promise<unknown>>;
let status: Record<number, number>;
/** Without the reads of single rows (`limit=1`), by which a walk checks itself. */
const listReads = () => fetchMock.mock.calls.map(([u]) => String(u)).filter((u) => u.startsWith('/automations?') && u.endsWith('&limit=100'));
const deferred = () => { let open!: () => void; const wait = new Promise<void>((r) => { open = r; }); return { wait, open }; };

beforeEach(() => {
  window.location.hash = '';
  gate = {};
  status = {};
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (input, init) => {
    const url = new URL(String(input), 'http://x');
    if (url.pathname === '/automations' && !init?.method) {
      const page = Number(url.searchParams.get('page') ?? 1);
      const limit = Number(url.searchParams.get('limit') ?? 50);
      const rows = list.slice((page - 1) * limit, page * limit);
      const total = list.length;
      const answer = status[page] ?? 200;
      await gate[page];
      return answer === 200 ? json({ data: rows, pagination: { page, limit, total } }) : json({ error: 'x' }, answer);
    }
    const one = list.find((j) => url.pathname === `/automations/${j.id}`);
    if (one && !init?.method) return json(one);
    return json({ error: 'Automation not found' }, url.pathname.endsWith('/trigger') || init?.method ? 200 : 404);
  });
});

const search = (text: string) => fireEvent.change(screen.getByRole('searchbox'), { target: { value: text } });

describe('AutomationsPage reads every job', () => {
  it('finds a job of the third page, and counts all of them', async () => {
    list = jobs(240);
    render(<AutomationsPage />);
    await screen.findByText('240 of 240 automations');
    expect(listReads()).toEqual([1, 2, 3].map((p) => `/automations?page=${p}&limit=100`));
    search('Job 231');
    expect(screen.getByText('Job 231')).toBeInTheDocument();
  });

  it('shows the first page at once, and calls neither the count nor "no results" certain until everything is read', async () => {
    list = jobs(240);
    const second = deferred();
    gate[2] = second.wait;
    render(<AutomationsPage />);
    expect(await screen.findByText('Job 1')).toBeInTheDocument();
    expect(screen.getByTestId('automations-reading')).toHaveTextContent('100 of 240');
    expect(screen.queryByText(/of 100 automations/)).toBeNull();
    search('Job 231');
    expect(screen.getByTestId('automations-empty')).toHaveTextContent('so far');
    await act(async () => second.open());
    expect(await screen.findByText('Job 231')).toBeInTheDocument();
    expect(screen.queryByTestId('automations-reading')).toBeNull();
  });

  it('names its limit: 1,000 of 1,240 jobs', async () => {
    list = jobs(1240);
    render(<AutomationsPage />);
    expect(await screen.findByTestId('automations-cut')).toHaveTextContent('1,000 of 1,240 jobs');
    expect(listReads()).toHaveLength(10);
    search('Job 1239');
    expect(screen.getByTestId('automations-empty')).toHaveTextContent('1,000');
  });

  it('keeps the rows when a page fails, says so, and Retry reads the rest', async () => {
    list = jobs(240);
    status[2] = 500;
    render(<AutomationsPage />);
    const failed = await screen.findByTestId('automations-read-failed');
    expect(failed).toHaveTextContent('100 of 240');
    expect(screen.getByText('Job 1')).toBeInTheDocument();
    status = {};
    fireEvent.click(screen.getByTestId('automations-read-failed-retry'));
    expect(await screen.findByText('240 of 240 automations')).toBeInTheDocument();
    expect(screen.queryByTestId('automations-read-failed')).toBeNull();
  });

  it('replaces the rows after a background read only when that is complete', async () => {
    list = jobs(240);
    render(<AutomationsPage />);
    await screen.findByText('240 of 240 automations');
    const second = deferred();
    gate[2] = second.wait;
    list = [job(1, { name: 'Renamed' }), ...jobs(230).slice(1)];
    fireEvent.click(screen.getByTestId('automation-run-job-1'));
    await waitFor(() => expect(listReads()).toHaveLength(5));
    expect(screen.getByText('Job 1')).toBeInTheDocument();
    expect(screen.getByText('240 of 240 automations')).toBeInTheDocument();
    await act(async () => second.open());
    expect(await screen.findByText('Renamed')).toBeInTheDocument();
    expect(screen.getByText('230 of 230 automations')).toBeInTheDocument();
  });

  it.each(['failed', 'changed'])('says so when the background read %s, and keeps the rows', async (how) => {
    list = jobs(240);
    render(<AutomationsPage />);
    await screen.findByText('240 of 240 automations');
    if (how === 'failed') status[2] = 500;
    else {
      const normal = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (input, init) => {
        if (String(input).startsWith('/automations?')) list = list.slice(1);
        return normal(input, init);
      });
    }
    fireEvent.click(screen.getByTestId('automation-run-job-1'));
    expect(await screen.findByTestId('automations-refresh-failed')).toBeInTheDocument();
    expect(screen.getByText('Job 1')).toBeInTheDocument();
    expect(screen.getByText('240 of 240 automations')).toBeInTheDocument();
  });

  it('does not open an automation that belongs to a monitor by its address', async () => {
    list = [...jobs(2), job(3, { managedByMonitorId: 'mon-1' })];
    window.location.hash = '#runs-job-3';
    render(<AutomationsPage />);
    expect(await screen.findByTestId('automations-link-missing')).toBeInTheDocument();
    expect(screen.queryByTestId('history')).toBeNull();
  });

  it('never lets an older read replace a newer one', async () => {
    list = jobs(3);
    render(<AutomationsPage />);
    await screen.findByText('3 of 3 automations');
    const slow = deferred();
    gate[1] = slow.wait;
    list = [job(1, { name: 'Older answer' })];
    fireEvent.click(screen.getByTestId('automation-run-job-1'));
    await waitFor(() => expect(listReads()).toHaveLength(2));
    gate = {};
    list = [job(1, { name: 'Newer answer' }), job(2)];
    fireEvent.click(screen.getByTestId('automation-run-job-2'));
    expect(await screen.findByText('Newer answer')).toBeInTheDocument();
    await act(async () => slow.open());
    expect(screen.getByText('Newer answer')).toBeInTheDocument();
    expect(screen.queryByText('Older answer')).toBeNull();
  });

  it('does not take back a switch that was changed while the list was being read', async () => {
    list = jobs(150);
    const second = deferred();
    gate[2] = second.wait;
    render(<AutomationsPage />);
    await screen.findByText('Job 1');
    list = [job(1, { enabled: false }), ...jobs(150).slice(1)];
    fireEvent.click(screen.getByTestId('automation-toggle-job-1'));
    await waitFor(() => expect(screen.getByTestId('automation-toggle-job-1')).not.toBeChecked());
    await act(async () => second.open());
    await screen.findByText('150 of 150 automations');
    expect(screen.getByTestId('automation-toggle-job-1')).not.toBeChecked();
  });

  it('opens a link to a job that no page read so far holds', async () => {
    list = jobs(240);
    gate[2] = new Promise(() => {});
    window.location.hash = '#runs-job-222';
    render(<AutomationsPage />);
    expect(await screen.findByTestId('history')).toHaveTextContent('Job 222');
  });

  it('says that a linked job is not there', async () => {
    list = jobs(2);
    window.location.hash = '#runs-gone';
    render(<AutomationsPage />);
    expect(await screen.findByTestId('automations-link-missing')).toBeInTheDocument();
    expect(screen.queryByTestId('history')).toBeNull();
  });

  it('offers Retry for a linked job that could not be read, and opens it then', async () => {
    list = jobs(240);
    gate[2] = new Promise(() => {});
    const normal = fetchMock.getMockImplementation()!;
    let broken = true;
    fetchMock.mockImplementation(async (input, init) =>
      broken && String(input) === '/automations/job-222' ? json({ error: 'x' }, 500) : normal(input, init));
    window.location.hash = '#runs-job-222';
    render(<AutomationsPage />);
    expect(await screen.findByTestId('automations-link-failed')).toBeInTheDocument();
    expect(screen.queryByTestId('automations-link-missing')).toBeNull();
    broken = false;
    fireEvent.click(screen.getByTestId('automations-link-failed-retry'));
    expect(await screen.findByTestId('history')).toHaveTextContent('Job 222');
    expect(screen.queryByTestId('automations-link-failed')).toBeNull();
  });
});
