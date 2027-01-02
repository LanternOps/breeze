// What the Jobs list does as a shared list: its order, search and page in the address, and only what a person may do.
import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
  handleSessionExpired: vi.fn(),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../../stores/featuresStore', () => ({ useFlowsGate: () => ({ enabled: false, loaded: true }) }));
vi.mock('./AutomationRunHistory', () => ({
  default: ({ automationName, onClose }: { automationName: string; onClose: () => void }) => (
    <button type="button" data-testid="history" onClick={onClose}>{automationName}</button>
  ),
}));

import AutomationsPage from './AutomationsPage';
import { navigateTo } from '@/lib/navigation';
import { showToast } from '../shared/Toast';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { isOff, jobAction, jobRow, jobsAddress, jobsPerson, jobSwitch, listsJob } from './jobsListTestKit';

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown): Response => ({ ok: true, status: 200, json: async () => payload }) as unknown as Response;
const job = (n: number, over: Record<string, unknown> = {}) => ({
  id: `job-${n}`, name: `Job ${n}`, orgId: 'org-1', enabled: true, trigger: { type: 'manual' },
  createdAt: '2026-09-01T00:00:00.000Z', updatedAt: '2026-09-01T00:00:00.000Z', ...over,
});
const jobs = (n: number) => Array.from({ length: n }, (_, i) => job(i + 1));

let list: ReturnType<typeof jobs>;
let total: number | null;
beforeEach(() => {
  total = null;
  window.location.hash = '';
  useAuthStore.setState(jobsPerson());
  useOrgStore.setState({ currentOrgId: 'org-1', allOrgs: false, organizations: [] } as never);
  fetchMock.mockReset().mockImplementation(async (input, init) => {
    const url = new URL(String(input), 'http://x');
    if (init?.method || url.pathname !== '/automations') return json({ success: true });
    const page = Number(url.searchParams.get('page'));
    const limit = Number(url.searchParams.get('limit'));
    return json({ data: list.slice((page - 1) * limit, page * limit), pagination: { total: total ?? list.length } });
  });
});
afterEach(() => {
  useAuthStore.setState({ user: null } as never);
  window.location.hash = '';
});

const table = () => screen.findByTestId('automations-table');
const names = async () => within(await table()).getAllByRole('row').slice(1).map((row) => row.querySelector('[data-name-cell]')!.textContent);
const search = (text: string) => fireEvent.change(screen.getByRole('textbox', { name: 'Search jobs...' }), { target: { value: text } });

describe('the Jobs list keeps its order, search and page in the address', () => {
  it('shows fifty jobs, then the rest on page 2', async () => {
    list = jobs(60);
    render(<AutomationsPage />);
    await waitFor(async () => expect(await names()).toHaveLength(50));
    fireEvent.click(screen.getByTestId('automations-pager-next'));
    expect(await names()).toHaveLength(10);
    expect(window.location.hash).toContain('jobs.page=2');
  });

  it('sorts all jobs by name, on every page', async () => {
    list = [...jobs(60).map((one, i) => ({ ...one, name: `Job ${String(60 - i).padStart(2, '0')}` }))];
    render(<AutomationsPage />);
    fireEvent.click(await screen.findByTestId('automations-table-sort-name'));
    expect((await names())[0]).toContain('Job 01');
    expect(window.location.hash).toContain('jobs.sort=name.asc');
  });

  it('opens a link that names a tab, a search and an order', async () => {
    list = [job(1, { name: 'Clean B' }), job(2, { name: 'Clean A' }), job(3, { name: 'Report' }), job(4, { name: 'Clean C', trigger: { type: 'schedule' } })];
    window.location.hash = '#on-demand&jobs.q=clean&jobs.sort=name.asc';
    render(<AutomationsPage />);
    await waitFor(async () => expect((await names()).map((name) => name!.slice(0, 7))).toEqual(['Clean A', 'Clean B']));
    expect(screen.getByTestId('automations-tab-on-demand')).toHaveAttribute('aria-current', 'page');
  });

  it('another tab keeps the search and goes to page 1', async () => {
    list = [...jobs(60), job(61, { name: 'Job scheduled', trigger: { type: 'schedule' } })];
    window.location.hash = '#all&jobs.q=job&jobs.page=2';
    render(<AutomationsPage />);
    await table();
    fireEvent.click(screen.getByTestId('automations-tab-scheduled'));
    await waitFor(() => expect(listsJob('Job scheduled')).toBe(true));
    expect(jobsAddress()).toBe('scheduled');
    expect(window.location.hash).toContain('jobs.q=job');
    expect(window.location.hash).not.toContain('jobs.page');
  });

  it('the run history opens and closes over the same page of the list', async () => {
    list = jobs(60);
    window.location.hash = '#on-demand&jobs.page=2';
    render(<AutomationsPage />);
    const history = jobAction(await jobRow('Job 55'), 'history')!;
    await act(async () => { fireEvent.click(history); });
    expect(jobsAddress()).toBe('runs-job-55');
    expect(listsJob('Job 55')).toBe(true);
    fireEvent.click(screen.getByTestId('history'));
    expect(jobsAddress()).toBe('on-demand');
    expect(window.location.hash).toContain('jobs.page=2');
    expect(listsJob('Job 55')).toBe(true);
  });

  it('switching a job off leaves the page where it is', async () => {
    list = jobs(60);
    window.location.hash = '#all&jobs.page=2';
    render(<AutomationsPage />);
    fireEvent.click(jobSwitch(await jobRow('Job 55'))!);
    await waitFor(async () => expect(jobSwitch(await jobRow('Job 55'))).not.toBeChecked());
    expect(window.location.hash).toContain('jobs.page=2');
  });

  it('a part of the jobs takes no order: it would look like one of all', async () => {
    list = jobs(1240);
    window.location.hash = '#all&jobs.sort=name.asc';
    render(<AutomationsPage />);
    await screen.findByTestId('automations-cut');
    expect(screen.queryByTestId('automations-table-sort-name')).toBeNull();
    expect(screen.getByTestId('automations-table-sort-disabled-name')).toHaveAttribute('title', 'Only a part of the jobs was read, so they cannot be sorted.');
  });

  it('says that nothing matches, and Clear shows the jobs again', async () => {
    list = jobs(3);
    render(<AutomationsPage />);
    await table();
    search('nowhere');
    fireEvent.click(await screen.findByTestId('automations-state-clear-filters'));
    expect(await names()).toHaveLength(3);
  });
});

describe('the Jobs list offers only what a person may do', () => {
  it('someone who may only read sees whether a job is on, and its run history', async () => {
    useAuthStore.setState(jobsPerson(['read']));
    list = [job(1), job(2, { enabled: false })];
    render(<AutomationsPage />);
    const row = await jobRow('Job 1');
    expect(jobSwitch(row)).toBeNull();
    expect(within(row).getByText('Enabled')).toBeInTheDocument();
    expect(within(await jobRow('Job 2')).getByText('Disabled')).toBeInTheDocument();
    for (const action of ['run', 'edit', 'delete'] as const) expect(jobAction(row, action)).toBeNull();
    expect(jobAction(row, 'history')).not.toBeNull();
    expect(within(row).queryByRole('link', { name: 'Job 1' })).toBeNull();
    expect(screen.queryByTestId('automations-new')).toBeNull();
  });

  it('a job of every organization is locked, with the reason, without access to all of them', async () => {
    useAuthStore.setState(jobsPerson(['read', 'write'], false));
    list = [job(1, { orgId: null })];
    render(<AutomationsPage />);
    const row = await jobRow('Job 1');
    expect(isOff(jobSwitch(row))).toBe(true);
    for (const action of ['run', 'edit', 'delete'] as const) expect(isOff(jobAction(row, action))).toBe(true);
    expect(jobAction(row, 'run')).toHaveAttribute('title', 'This job applies to every organization. Only a person with access to all of them can change or run it.');
  });

  it('the name leads to the editor', async () => {
    list = [job(1)];
    render(<AutomationsPage />);
    expect(within(await jobRow('Job 1')).getByRole('link', { name: 'Job 1' })).toHaveAttribute('href', '/jobs/job-1');
  });

  it('names the organization of each job while all organizations are in view', async () => {
    useOrgStore.setState({ currentOrgId: null, allOrgs: true, organizations: [{ id: 'org-1', name: 'Contoso' }] } as never);
    list = [job(1)];
    render(<AutomationsPage />);
    expect(within(await jobRow('Job 1')).getByText('Contoso')).toBeInTheDocument();
    expect(within(await table()).getByRole('columnheader', { name: 'Organization' })).toBeInTheDocument();
  });
});

describe('"View run" in the message after a start', () => {
  afterEach(() => window.history.replaceState(null, '', '/'));

  it('opens the run over the list as it is', async () => {
    window.history.replaceState(null, '', '/jobs#all&jobs.q=Job&jobs.page=2');
    list = jobs(60);
    render(<AutomationsPage />);
    fireEvent.click(jobAction(await jobRow('Job 60'), 'run')!);
    await waitFor(() => expect(showToast).toHaveBeenCalled());
    act(() => vi.mocked(showToast).mock.calls.at(-1)![0].action!.onClick());
    const address = vi.mocked(navigateTo).mock.calls.at(-1)![0];
    expect(address).toMatch(/^\/jobs#runs-job-60&/);
    expect(address).toContain('jobs.q=Job');
    expect(address).toContain('jobs.page=2');
  });
});
