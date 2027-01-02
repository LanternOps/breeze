// What the Jobs list asks for, offers and links to. Written on the list before it used the shared one.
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
vi.mock('../../stores/featuresStore', () => ({ useFlowsGate: () => ({ enabled: true, loaded: true }) }));
vi.mock('./conversion/conversionApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./conversion/conversionApi')>()),
  listConversions: vi.fn(async () => ({ conversions: [], total: 0 })),
}));
vi.mock('./conversion/ConversionPanel', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./conversion/ConversionPanel')>()),
  ConversionPanel: ({ job }: { job: { name: string } }) => <div data-testid="panel">{job.name}</div>,
}));
vi.mock('./AutomationRunHistory', () => ({
  default: ({ automationName, openRunId }: { automationName: string; openRunId: string | null }) => (
    <div data-testid="history">{automationName} {openRunId}</div>
  ),
}));

import AutomationsPage from './AutomationsPage';
import { navigateTo } from '@/lib/navigation';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { isOff, jobAction, jobRow, jobsAddress, jobsPerson, jobSwitch, listsJob } from './jobsListTestKit';

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, json: async () => payload }) as unknown as Response;

const base = { orgId: 'org-1', enabled: true, createdAt: '2026-09-01T00:00:00.000Z', updatedAt: '2026-09-01T00:00:00.000Z' };
const JOBS = [
  { ...base, id: 'j-1', name: 'Nightly cleanup', trigger: { type: 'schedule' } },
  { ...base, id: 'j-2', name: 'On request', trigger: { type: 'manual' } },
  { ...base, id: 'j-3', name: 'Inbound hook', trigger: { type: 'webhook' } },
  { ...base, id: 'j-4', name: 'On an alert', trigger: { type: 'event' } },
  { ...base, id: 'j-5', name: 'Kept by an agent', trigger: { type: 'manual' }, managedByAgentId: 'agent-1' },
  { ...base, id: 'j-6', name: 'Lives as a flow', trigger: { type: 'manual' }, conversion: { id: 'c-6', state: 'switched', flowId: 'f-6' } },
  { ...base, id: 'j-7', name: 'Off', enabled: false, trigger: { type: 'manual' } },
];

const requests = () => fetchMock.mock.calls.map(([url, init]) => `${init?.method ?? 'GET'} ${String(url)}`);

beforeEach(() => {
  window.location.hash = '';
  useAuthStore.setState(jobsPerson());
  vi.mocked(navigateTo).mockReset();
  fetchMock.mockReset().mockImplementation(async (input, init) => {
    if (!init?.method && String(input).startsWith('/automations?')) return json({ data: JOBS, pagination: { total: JOBS.length } });
    return json({ success: true, run: { id: 'run-1', status: 'running' } });
  });
});
afterEach(() => {
  useAuthStore.setState({ user: null, preferencesUnread: false } as never);
  window.location.hash = '';
});

describe('Jobs: the requests', () => {
  it('reads the list, a hundred at a time, without an order or a search', async () => {
    render(<AutomationsPage />);
    await jobRow('Nightly cleanup');
    expect(requests()).toEqual(['GET /automations?page=1&limit=100']);
  });

  it('"Run now" starts the job', async () => {
    render(<AutomationsPage />);
    fireEvent.click(jobAction(await jobRow('Nightly cleanup'), 'run')!);
    await waitFor(() => expect(requests()).toContain('POST /automations/j-1/trigger'));
  });

  it('the switch turns the job off', async () => {
    render(<AutomationsPage />);
    fireEvent.click(jobSwitch(await jobRow('Nightly cleanup'))!);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/automations/j-1', { method: 'PUT', body: '{"enabled":false}' }));
  });

  it('Delete asks about the job by name, then deletes it', async () => {
    render(<AutomationsPage />);
    fireEvent.click(jobAction(await jobRow('Nightly cleanup'), 'delete')!);
    const question = await screen.findByRole('dialog', { name: 'Delete job' });
    expect(question).toHaveTextContent('Delete “Nightly cleanup”? This action cannot be undone.');
    fireEvent.click(within(question).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(requests()).toContain('DELETE /automations/j-1'));
  });

  it('Edit opens the editor of the job', async () => {
    render(<AutomationsPage />);
    fireEvent.click(jobAction(await jobRow('Nightly cleanup'), 'edit')!);
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/jobs/j-1'));
  });
});

describe('Jobs: what a row offers', () => {
  it.each(['Kept by an agent', 'Lives as a flow'])('"%s" can only be read', async (name) => {
    render(<AutomationsPage />);
    const row = await jobRow(name);
    expect(isOff(jobSwitch(row))).toBe(true);
    for (const action of ['run', 'edit', 'delete'] as const) expect(isOff(jobAction(row, action))).toBe(true);
    expect(isOff(jobAction(row, 'history'))).toBe(false);
  });

  it('a job that is off is not started, and can be edited', async () => {
    render(<AutomationsPage />);
    const row = await jobRow('Off');
    expect(isOff(jobAction(row, 'run'))).toBe(true);
    expect(isOff(jobAction(row, 'edit'))).toBe(false);
  });

  it('a job that lives on as a flow links to it', async () => {
    render(<AutomationsPage />);
    expect(within(await jobRow('Lives as a flow')).getByRole('link', { name: /moved to flows/i })).toHaveAttribute('href', '/flows/f-6');
  });
});

describe('Jobs: the addresses that lead here', () => {
  const open = (hash: string) => {
    window.location.hash = hash;
    render(<AutomationsPage />);
  };

  it('/jobs (menu, a notification, the flows page) shows every job', async () => {
    open('');
    for (const { name } of JOBS) expect(await jobRow(name)).toBeInTheDocument();
  });

  it.each([
    ['#scheduled', 'Nightly cleanup'], ['#on-demand', 'On request'], ['#webhooks', 'Inbound hook'], ['#event-rules', 'On an alert'],
  ])('%s shows the jobs of its tab', async (hash, name) => {
    open(hash);
    await jobRow(name);
    expect(JOBS.filter((job) => ['j-1', 'j-2', 'j-3', 'j-4'].includes(job.id) && listsJob(job.name)).map((job) => job.name)).toEqual([name]);
  });

  it('#runs-<job>/<run> (the message after a start) opens that run', async () => {
    open('#runs-j-2/run-9');
    expect(await screen.findByTestId('history')).toHaveTextContent('On request run-9');
  });

  it('#convert-<job> (the record of a flow) opens the panel of the job', async () => {
    open('#convert-j-6');
    expect(await screen.findByTestId('panel')).toHaveTextContent('Lives as a flow');
  });

  it('the menu opens the run history under its own address', async () => {
    open('');
    const history = jobAction(await jobRow('On request'), 'history')!;
    await act(async () => { fireEvent.click(history); });
    await waitFor(() => expect(jobsAddress()).toBe('runs-j-2'));
    expect(screen.getByTestId('history')).toHaveTextContent('On request');
  });
});
