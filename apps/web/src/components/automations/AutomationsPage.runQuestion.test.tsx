/** The question before a job is started: what starts, and on which devices. */
import '@/lib/i18n';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()), fetchWithAuth: vi.fn(), handleSessionExpired: vi.fn(),
}));
vi.mock('@/lib/permissions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/permissions')>()), usePermissions: () => ({ permissions: [], can: () => true }),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

import AutomationsPage from './AutomationsPage';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { jobAction, jobRow } from './jobsListTestKit';

const fetchMock = vi.mocked(fetchWithAuth);
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const FILTER = { operator: 'AND', conditions: [{ field: 'osType', operator: 'equals', value: 'windows' }] };
let job: Record<string, unknown>;
let countStatus: number;
const starts = () => fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/trigger')).length;

beforeEach(() => {
  window.location.hash = '';
  countStatus = 200;
  job = { id: 'j1', name: 'Nightly cleanup', orgId: 'o1', enabled: true, trigger: { type: 'manual' }, conditions: { type: 'all' } };
  useOrgStore.setState({ currentOrgId: 'o1', organizations: [{ id: 'o1', name: 'Contoso' }] as never });
  fetchMock.mockReset().mockImplementation(async (input) => {
    const url = String(input);
    if (url.startsWith('/automations?')) return json({ data: [job] });
    if (url.startsWith('/devices/options')) return json({ data: [], page: { total: 12, organizationCount: 3 } }, countStatus);
    if (url.startsWith('/filters/preview')) return json({ data: { totalCount: 4 } }, countStatus);
    if (url.startsWith('/groups')) return json({ data: [{ id: 'g1', name: 'Servers' }, { id: 'g2', name: 'Kiosks' }] });
    return json({ run: { id: 'run-1', status: 'running' } });
  });
});

const ask = async () => {
  render(<AutomationsPage />);
  fireEvent.click(jobAction(await jobRow('Nightly cleanup'), 'run')!);
  return screen.findByTestId('job-run-dialog');
};

describe('Run on a job asks first', () => {
  it('names the job, its organization and how many devices it reaches, and starts nothing yet', async () => {
    const question = await ask();
    expect(question).toHaveTextContent('Nightly cleanup');
    expect(question).toHaveTextContent('Contoso');
    expect(question).toHaveTextContent('All Devices');
    await waitFor(() => expect(question).toHaveTextContent('12 devices'));
    expect(starts()).toBe(0);
  });

  it('starts it once after the answer, and the question is gone', async () => {
    await ask();
    const confirm = screen.getByTestId('job-run-confirm');
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    await waitFor(() => expect(starts()).toBe(1));
    expect(screen.queryByTestId('job-run-dialog')).toBeNull();
  });

  it('Cancel starts nothing', async () => {
    await ask();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByTestId('job-run-dialog')).toBeNull();
    expect(starts()).toBe(0);
  });

  it.each([
    ['devices that were picked', { type: 'devices', deviceIds: ['a', 'b'] }, '2 devices selected'],
    ['device groups, by name', { type: 'groups', groupIds: ['g1', 'g2'] }, 'Device groups: Servers, Kiosks'],
    ['groups that are not in the list, by number', { type: 'groups', groupIds: ['g1', 'gone'] }, '2 groups selected'],
    ['conditions, without a number of devices', [{ type: 'os', operator: 'is', value: 'windows' }, { type: 'tag', value: '' }], 'The devices that match its 1 condition'],
    ['a filter, with its number', { type: 'filter', filter: FILTER }, '4 devices'],
    ['no condition that counts: all devices', [{ type: 'site', value: '' }], 'All Devices'],
    ['nothing stored: all devices', null, 'All Devices'],
  ])('%s', async (_name, conditions, text) => {
    job.conditions = conditions;
    const question = await ask();
    await waitFor(() => expect(question).toHaveTextContent(text));
  });

  it('a device list of the trigger is the target when nothing else is stored', async () => {
    Object.assign(job, { conditions: null, trigger: { type: 'manual', deviceIds: ['a', 'b', 'c'] } });
    expect(await ask()).toHaveTextContent('3 devices selected');
  });

  it('a job of every organization says so, and counts all of them', async () => {
    job.orgId = null;
    const question = await ask();
    expect(question).toHaveTextContent('All organizations');
    await waitFor(() => expect(question).toHaveTextContent('12 devices in 3 organizations'));
  });

  it('a number that could not be read is never 0, and the job can still be started', async () => {
    countStatus = 500;
    const question = await ask();
    expect(await screen.findByTestId('target-count-error')).toBeInTheDocument();
    expect(question).not.toHaveTextContent('0 devices');
    fireEvent.click(screen.getByTestId('job-run-confirm'));
    await waitFor(() => expect(starts()).toBe(1));
  });
});
