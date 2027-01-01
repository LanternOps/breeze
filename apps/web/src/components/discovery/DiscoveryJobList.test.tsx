import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import DiscoveryJobList from './DiscoveryJobList';
import { fetchWithAuth } from '../../stores/auth';
import { DISCOVERY_LEGACY_KEYS } from '../networkAssets/legacyAssetKeys';
import { networkAssetSupports } from '../networkAssets/networkAssetSource';
import { translateLegacyFilterKeys } from '../shared/filter/legacyFilterKeys';
import { parseListHash } from '../shared/list/useListHashState';
import { showToast } from '../shared/Toast';
import { parseDiscoveryHash } from './discoveryHash';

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

describe('DiscoveryJobList: filters live in the address', () => {
  beforeEach(() => {
    jobs = [job('j-1'), job('j-2', { status: 'failed', profileId: 'p-2', profileName: 'Branch sweep' })];
  });

  it('a filter that is set is still there after a reload, and can be taken off', async () => {
    const view = await show();
    fireEvent.click(screen.getByRole('button', { name: /^Failed/ }));
    expect(window.location.hash).toBe('#jobs&jobs.status=failed');
    view.unmount();

    await show();
    expect(table().getByText('Branch sweep')).toBeInTheDocument();
    expect(table().queryByText('HQ sweep')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Clear all' }));
    expect(window.location.hash).toBe('#jobs');
    expect(table().getByText('HQ sweep')).toBeInTheDocument();
  });

  it('Back brings the filter back', async () => {
    window.history.replaceState(null, '', '/discovery#jobs&jobs.profile=p-2');
    await show();
    act(() => { window.location.hash = '#jobs'; });
    await waitFor(() => expect(table().getByText('HQ sweep')).toBeInTheDocument());
    window.history.back();
    await waitFor(() => expect(table().queryByText('HQ sweep')).not.toBeInTheDocument());
    expect(window.location.hash).toBe('#jobs&jobs.profile=p-2');
    expect(table().getByText('Branch sweep')).toBeInTheDocument();
  });

  it.each([
    ['loading', 'Loading…'],
    ['failed', 'Profile name not available'],
    ['known', 'Unknown profile'],
  ] as const)('a profile without a name, with the profiles %s, reads "%s"', async (profileNamesState, name) => {
    window.history.replaceState(null, '', '/discovery#jobs&jobs.profile=p-9');
    await show({ profileNames: {}, profileNamesState });
    expect(screen.getByText(name)).toBeInTheDocument();
  });

  it('names the profile of the filter also when it has no job, and offers all jobs', async () => {
    window.history.replaceState(null, '', '/discovery#jobs&jobs.profile=p-9');
    await show({ profileNames: { 'p-9': 'Lab sweep' } });
    expect(screen.getByText('Lab sweep')).toBeInTheDocument();
    expect(table().getByText('No jobs for this profile yet.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Clear filter' }));
    expect(window.location.hash).toBe('#jobs');
    expect(table().getByText('HQ sweep')).toBeInTheDocument();
  });

  it('says that filters hide the jobs, not that there are none', async () => {
    window.history.replaceState(null, '', '/discovery#jobs&jobs.status=running');
    await show();
    expect(table().getByText('No jobs match the current filters.')).toBeInTheDocument();
  });

  it('does not call a subnet empty when the profiles could not be read', async () => {
    window.history.replaceState(null, '', '/discovery#jobs&jobs.subnet=10.0.0.0%2F24');
    await show({ profilesLoading: false });
    expect(table().getByText(/the jobs of this subnet are not known/)).toBeInTheDocument();
  });

  it('ignores a status it does not know', async () => {
    window.history.replaceState(null, '', '/discovery#jobs&jobs.status=toString');
    await show();
    expect(table().getByText('HQ sweep')).toBeInTheDocument();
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
