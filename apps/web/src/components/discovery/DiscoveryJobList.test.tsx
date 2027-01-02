import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import DiscoveryJobList from './DiscoveryJobList';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { DISCOVERY_LEGACY_KEYS } from '../networkAssets/legacyAssetKeys';
import { networkAssetSupports } from '../networkAssets/networkAssetSource';
import { useOrgStore } from '../../stores/orgStore';
import { translateLegacyFilterKeys } from '../shared/filter/legacyFilterKeys';
import { parseListHash } from '../shared/list/useListHashState';
import { showToast } from '../shared/Toast';
import { parseDiscoveryHash } from './discoveryHash';
import { tableRows } from './rowActionsTestKit';

vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }) }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);
const res = (body: unknown, status = 200) =>
  ({ ok: status < 400, status, json: async () => body }) as unknown as Response;

const job = (id: string, over: Record<string, unknown> = {}) => ({
  id, profileId: 'p-1', profileName: 'HQ sweep', status: 'completed', hostsScanned: 20, hostsDiscovered: 5, newAssets: 1, ...over,
});

let jobs: unknown[];
let cancelStatus: number;
beforeEach(() => {
  vi.clearAllMocks();
  window.history.replaceState(null, '', '/discovery#jobs');
  jobs = [job('j-1')];
  cancelStatus = 200;
  fetchMock.mockImplementation(async (_url, init) =>
    init?.method === 'POST'
      ? res(cancelStatus === 200 ? { id: 'j-1', status: 'cancelled' } : { error: 'Cannot cancel job with status: completed' }, cancelStatus)
      : res({ data: jobs }));
});

const table = () => within(screen.getByTestId('responsive-table-desktop'));
async function show(props: Parameters<typeof DiscoveryJobList>[0] = {}) {
  const view = render(<DiscoveryJobList {...props} />);
  await screen.findByTestId('responsive-table-desktop');
  return view;
}
const posts = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST');

describe('DiscoveryJobList: how far a scan came', () => {
  it.each(['failed', 'cancelled'])('a %s scan shows no percentage the server did not send', async (status) => {
    jobs = [job('j-1', { status })];
    await show();
    expect(table().queryByText(/%$/)).not.toBeInTheDocument();
    expect(table().getAllByText('Not reported').length).toBeGreaterThan(0);
  });

  it('a failed scan shows the progress the server does send', async () => {
    jobs = [job('j-1', { status: 'failed', progress: 40 })];
    await show();
    expect(table().getByText('40%')).toBeInTheDocument();
  });

  it('shows no host count the server did not send', async () => {
    jobs = [job('j-1', { status: 'failed', hostsScanned: null, hostsDiscovered: null })];
    await show();
    expect(table().queryByText(/0 \/ 0/)).not.toBeInTheDocument();
    expect(table().getAllByText('Not reported')).toHaveLength(2);
  });

  it('shows the hosts that were counted, a real 0 too', async () => {
    jobs = [job('j-1', { hostsScanned: 254, hostsDiscovered: 0 })];
    await show();
    expect(table().getByText('0 / 254')).toBeInTheDocument();
  });

  it('a completed scan is at 100%', async () => {
    await show();
    expect(table().getByText('100%')).toBeInTheDocument();
  });
});

describe('DiscoveryJobList: where a job leads', () => {
  it('the assets and the profile name are links to that profile', async () => {
    const profileId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    jobs = [job('j-1', { profileId })];
    await show();
    const href = table().getByRole('link', { name: 'Assets' }).getAttribute('href') ?? '';
    // Read with the readers of the page the link opens: its tab, and the filter of its list.
    expect(parseDiscoveryHash(href)).toEqual({ tab: 'assets', siteId: null });
    const { filter, unreadableFilter } = parseListHash(href, { hashPrefix: 'assets' });
    expect(unreadableFilter).toBeUndefined();
    expect(filter).toEqual({ operator: 'AND', conditions: [{ field: 'profile', operator: 'equals', value: profileId }] });
    expect(networkAssetSupports(filter!)).toEqual({ ok: true });
    // Today's form: the page has nothing to rewrite.
    expect(translateLegacyFilterKeys(href, { hashPrefix: 'assets', legacyKeys: DISCOVERY_LEGACY_KEYS })).toBe(href);
    expect(table().getByRole('link', { name: 'HQ sweep' })).toHaveAttribute('href', `#profiles&profiles.profile=${profileId}`);
  });

  it('a job without a profile links nowhere', async () => {
    jobs = [job('j-1', { profileId: null, profileName: null })];
    await show();
    expect(table().queryByRole('link')).not.toBeInTheDocument();
    expect(table().getByText('Unknown profile')).toBeInTheDocument();
  });
});

/** The jobs in the table, by the name they show. */
const names = () => tableRows().map((tr) => within(tr).getAllByRole('link')[0]!.textContent);
const active = () => screen.getByTestId('discovery-jobs-filter-active');
/** What the list asks for in the address, as the list reads it. */
const conditions = () => (parseListHash(window.location.hash, { hashPrefix: 'jobs' }).filter?.conditions ?? [])
  .map((condition) => ('field' in condition ? `${condition.field}=${String(condition.value)}` : 'group'));

describe('DiscoveryJobList: filters live in the address', () => {
  beforeEach(() => {
    jobs = [job('j-1'), job('j-2', { status: 'failed', profileId: 'p-2', profileName: 'Branch sweep' })];
  });

  it('a filter that is set is still there after a reload, and can be taken off', async () => {
    const view = await show();
    fireEvent.click(screen.getByRole('button', { name: /^Failed/ }));
    await waitFor(() => expect(conditions()).toEqual(['status=failed']));
    view.unmount();

    await show();
    expect(names()).toEqual(['Branch sweep']);
    fireEvent.click(screen.getByRole('button', { name: /^Failed/ }));
    await waitFor(() => expect(names()).toEqual(['HQ sweep', 'Branch sweep']));
    expect(window.location.hash).toBe('#jobs');
  });

  it.each([
    ['jobs.profile=p-2', 'profile=p-2', ['Branch sweep']],
    ['jobs.status=completed', 'status=completed', ['HQ sweep']],
    ['jobs.subnet=10.0.0.0%2F24', 'subnet=10.0.0.0/24', ['HQ sweep']],
  ])('an address of before, #jobs&%s, opens the same jobs', async (key, condition, rows) => {
    window.history.replaceState(null, '', `/discovery#jobs&${key}`);
    await show({ profileSubnets: { 'p-1': ['10.0.0.0/24'], 'p-2': ['10.1.0.0/24'] } });
    expect(names()).toEqual(rows);
    expect(conditions()).toEqual([condition]);
  });

  it('Back brings the filter back', async () => {
    window.history.replaceState(null, '', '/discovery#jobs&jobs.profile=p-2');
    await show();
    act(() => { window.location.hash = '#jobs'; });
    await waitFor(() => expect(names()).toContain('HQ sweep'));
    window.history.back();
    await waitFor(() => expect(names()).toEqual(['Branch sweep']));
    expect(conditions()).toEqual(['profile=p-2']);
  });

  it.each([
    ['loading', 'Loading…'],
    ['failed', 'Profile name not available'],
    ['known', 'Unknown profile'],
  ] as const)('a profile without a name, with the profiles %s, reads "%s"', async (profileNamesState, name) => {
    window.history.replaceState(null, '', '/discovery#jobs&jobs.profile=p-9');
    render(<DiscoveryJobList profileNames={{}} profileNamesState={profileNamesState} />);
    await screen.findByTestId('discovery-jobs-no-jobs');
    expect(active()).toHaveTextContent(`Profile is ${name}`);
  });

  it('names the profile of the filter also when it has no job, and offers all jobs', async () => {
    window.history.replaceState(null, '', '/discovery#jobs&jobs.profile=p-9');
    render(<DiscoveryJobList profileNames={{ 'p-9': 'Lab sweep' }} />);
    expect(await screen.findByText('No jobs for this profile yet.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Remove filter: Profile is Lab sweep' }));
    await waitFor(() => expect(names()).toContain('HQ sweep'));
    expect(window.location.hash).toBe('#jobs');
  });

  it('says that filters hide the jobs, not that there are none', async () => {
    window.history.replaceState(null, '', '/discovery#jobs&jobs.status=running');
    render(<DiscoveryJobList />);
    expect(await screen.findByText('No discovery jobs match')).toBeInTheDocument();
  });

  it('does not call a subnet empty when the profiles could not be read', async () => {
    window.history.replaceState(null, '', '/discovery#jobs&jobs.subnet=10.0.0.0%2F24');
    render(<DiscoveryJobList profilesLoading={false} />);
    expect(await screen.findByText(/the jobs of this subnet are not known/)).toBeInTheDocument();
  });

  it('ignores a status it does not know', async () => {
    window.history.replaceState(null, '', '/discovery#jobs&jobs.status=toString');
    await show();
    expect(names()).toEqual(['HQ sweep', 'Branch sweep']);
  });

  it('the count of a status is the number of jobs its button shows, also next to another filter', async () => {
    jobs = [job('j-1'), job('j-2', { status: 'failed' }), job('j-3', { status: 'failed', profileId: 'p-2', profileName: 'Branch sweep' })];
    window.history.replaceState(null, '', '/discovery#jobs&jobs.profile=p-1');
    await show();
    const failed = screen.getByRole('button', { name: /^Failed/ });
    expect(failed).toHaveTextContent('1');
    fireEvent.click(failed);
    await waitFor(() => expect(tableRows()).toHaveLength(1));
  });
});

describe('DiscoveryJobList: many jobs', () => {
  it('searches and sorts all of them, and a quiet read leaves the page and the order alone', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      useAuthStore.setState({ user: { id: 'u1' } as never, preferencesUnread: false });
      jobs = Array.from({ length: 60 }, (_, i) => job(`j-${i}`, { profileName: `Sweep ${String(i).padStart(2, '0')}`, status: i === 0 ? 'running' : 'completed' }));
      await show();
      fireEvent.click(screen.getByTestId('discovery-jobs-table-sort-profile'));
      fireEvent.click(screen.getByTestId('discovery-jobs-table-sort-profile'));
      await waitFor(() => expect(names()[0]).toBe('Sweep 59'));
      fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
      await waitFor(() => expect(names()).toHaveLength(10));
      const address = window.location.hash;
      const before = names();
      const reads = fetchMock.mock.calls.length;
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
      expect(fetchMock.mock.calls.length).toBeGreaterThan(reads);
      expect(names()).toEqual(before);
      expect(window.location.hash).toBe(address);
      fireEvent.change(screen.getByRole('textbox', { name: 'Search by profile name' }), { target: { value: 'sweep 41' } });
      await waitFor(() => expect(names()).toEqual(['Sweep 41']));
    } finally {
      vi.useRealTimers();
      useAuthStore.setState({ user: null });
    }
  });

  it('a quiet read that fails keeps the jobs and says so', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      jobs = [job('j-1', { status: 'running' })];
      await show();
      fetchMock.mockImplementation(async () => res({}, 500));
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
      expect(await screen.findByRole('alert')).toHaveTextContent('This could not be refreshed. What is shown may be out of date.');
      expect(names()).toEqual(['HQ sweep']);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('DiscoveryJobList: cancelling a scan', () => {
  beforeEach(() => { jobs = [job('j-1', { status: 'running' })]; });
  const ask = () => fireEvent.click(table().getByRole('button', { name: 'Cancel the scan of HQ sweep' }));

  it('asks first, and names the profile and what is lost', async () => {
    await show();
    ask();
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('The scan of "HQ sweep" is marked as cancelled');
    expect(dialog).toHaveTextContent('An agent that is already scanning may still finish on its own.');
    expect(posts()).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Keep scanning' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(posts()).toHaveLength(0);
  });

  it('says that the scan was cancelled, and reads the jobs again', async () => {
    await show();
    ask();
    fireEvent.click(await screen.findByTestId('discovery-job-cancel-confirm'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'success', message: 'Scan of "HQ sweep" cancelled' })));
    expect(posts().map(([url]) => url)).toEqual(['/discovery/jobs/j-1/cancel']);
    await waitFor(() => expect(fetchMock.mock.calls.filter(([url]) => url === '/discovery/jobs')).toHaveLength(2));
  });

  it('a refusal reads as a failure, and the list is read again', async () => {
    cancelStatus = 400;
    await show();
    ask();
    fireEvent.click(await screen.findByTestId('discovery-job-cancel-confirm'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
    await waitFor(() => expect(fetchMock.mock.calls.filter(([url]) => url === '/discovery/jobs')).toHaveLength(2));
  });

  it('a poll that began before the cancel does not bring the running scan back', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await show();
      const route = fetchMock.getMockImplementation()!;
      const old = res({ data: jobs });
      let answerPoll: (response: Response) => void = () => {};
      fetchMock.mockImplementationOnce(() => new Promise((resolve) => { answerPoll = resolve; }));
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
      fetchMock.mockImplementation(route);
      jobs = [job('j-1', { status: 'cancelled' })];
      ask();
      fireEvent.click(await screen.findByTestId('discovery-job-cancel-confirm'));
      await waitFor(() => expect(table().getByText('Cancelled')).toBeInTheDocument());
      await act(async () => { answerPoll(old); });
      expect(table().getByText('Cancelled')).toBeInTheDocument();
      expect(table().queryByText('Running')).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });
});

it('two scans of the same name say which site they are of, in the row and before one is cancelled', async () => {
  useOrgStore.setState({ sites: [{ id: 's-1', name: 'Main office' }, { id: 's-2', name: 'Warehouse' }] as never });
  jobs = [job('j-1', { siteId: 's-1' }), job('j-2', { siteId: 's-2', status: 'running' })];
  await show();
  const [first, second] = tableRows();
  expect(first).toHaveTextContent('Main office');
  expect(second).toHaveTextContent('Warehouse');
  fireEvent.click(within(second!).getByRole('button', { name: /Cancel/ }));
  expect(await screen.findByRole('dialog')).toHaveAccessibleDescription(/Site: Warehouse$/);
});
