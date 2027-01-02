// What the four lists of Network Discovery ask the server for, which action they
// offer to whom, what their questions say, and which addresses open them.
// Written against the lists as they were before they moved onto the shared list.
import '@/lib/i18n';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import DiscoveryPage from './DiscoveryPage';
import { assetSummary } from './discoveryAssetFixtures';
import { actionIn, offered } from './rowActionsTestKit';
import { fetchWithAuth } from '../../stores/auth';
import { PALETTE_VIEWS } from '../../lib/palettePages';

vi.mock('../../stores/auth', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../stores/auth')>()), fetchWithAuth: vi.fn() }));

const SITE = '11111111-1111-4111-8111-111111111111';
const PROFILE = '33333333-3333-4333-8333-333333333333';
const OTHER_PROFILE = '66666666-6666-4666-8666-666666666666';
const BASELINE = '44444444-4444-4444-8444-444444444444';
const DEVICE = '55555555-5555-4555-8555-555555555555';
const orgStoreState = {
  currentOrgId: 'org-1',
  sites: [{ id: SITE, name: 'HQ' }],
  organizations: [], organizationsLoaded: true, error: null, allOrgs: false,
  fetchSites: vi.fn(), selectOrganization: vi.fn(),
};
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector?: (s: typeof orgStoreState) => unknown) => (selector ? selector(orgStoreState) : orgStoreState),
}));
vi.mock('../../lib/navigation', () => ({ navigateTo: vi.fn(async () => 'soft') }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
let granted: string[];
vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: (resource: string, action: string) => granted.includes(`${resource}:${action}`) }),
}));

const ALL = ['devices:read', 'devices:write', 'devices:execute', 'alerts:read', 'alerts:acknowledge'];
const res = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const profile = {
  id: PROFILE, name: 'HQ sweep', siteId: SITE, enabled: true, subnets: ['10.0.0.0/24'], methods: ['ping'],
  schedule: { type: 'manual' }, alertSettings: { enabled: true, alertOnNew: true },
};
const job = (id: string, status: string, over: Record<string, unknown> = {}) => ({
  id, profileId: PROFILE, profileName: `Scan ${id}`, status, createdAt: '2026-07-01T00:00:00Z', ...over,
});
const jobs = [
  job('waiting', 'pending'), job('planned', 'scheduled'), job('going', 'running'),
  job('done', 'completed', { hostsDiscovered: 3, hostsTargeted: 254 }), job('none', 'completed', { hostsDiscovered: 0, hostsTargeted: 254 }),
  job('broken', 'failed'), job('stopped', 'cancelled'), job('lab', 'failed', { profileId: OTHER_PROFILE }),
];
const baseline = {
  id: BASELINE, orgId: 'org-1', siteId: SITE, subnet: '10.0.0.0/24', lastScanAt: null, knownDevices: [],
  scanSchedule: { enabled: true, intervalHours: 4 }, alertSettings: { newDevice: true, disappeared: true, changed: true, rogueDevice: false },
  createdAt: '2026-07-01T00:00:00Z', updatedAt: '2026-07-01T00:00:00Z',
};
const change = (id: string, over: Record<string, unknown> = {}) => ({
  id, orgId: 'org-1', siteId: SITE, baselineId: null, profileId: PROFILE, eventType: 'new_device', ipAddress: '10.0.0.9', macAddress: null,
  hostname: `host-${id}`, detectedAt: '2026-07-01T00:00:00Z', acknowledged: false, createdAt: '2026-07-01T00:00:00Z', ...over,
});

const sent = (): string[] => vi.mocked(fetchWithAuth).mock.calls.map(([url, init]) => `${init?.method ?? 'GET'} ${String(url)}`);
const bodyOf = (path: string): unknown => {
  const call = vi.mocked(fetchWithAuth).mock.calls.find(([url, init]) => String(url) === path && init?.method !== undefined);
  return call?.[1]?.body === undefined ? undefined : JSON.parse(String(call[1].body));
};
const readsOf = (path: string): URLSearchParams[] =>
  sent().filter((line) => line.startsWith(`GET ${path}?`)).map((line) => new URLSearchParams(line.split('?')[1]));

beforeEach(() => {
  vi.clearAllMocks();
  granted = ALL;
  vi.mocked(fetchWithAuth).mockImplementation(async (url, init) => {
    const path = String(url);
    if (init?.method) return res({ data: {}, acknowledgedCount: 1 });
    if (path === `/discovery/profiles/${PROFILE}`) return res({ data: profile });
    if (path.startsWith('/discovery/profiles')) return res({ data: [profile, { ...profile, id: OTHER_PROFILE, name: 'Lab sweep', subnets: ['10.9.0.0/24'] }] });
    if (path === '/discovery/jobs') return res({ data: jobs });
    if (path.startsWith('/network/baselines')) return res({ data: [baseline], pagination: { total: 1 } });
    if (path.startsWith('/network/changes')) return res({ data: [change('new'), change('seen', { acknowledged: true })], pagination: { total: 2 } });
    if (path.startsWith('/network/assets/summary')) return res({ data: assetSummary() });
    if (path === `/orgs/sites/${SITE}`) return res({ id: SITE, name: 'HQ', orgId: 'org-1' });
    return res({ data: [] });
  });
});
afterEach(cleanup);

const desktop = () => within(screen.getByTestId('responsive-table-desktop'));
/** The name of a row, also where more text follows it in the same element. */
const starting = (text: string) => (content: string) => content.trim().startsWith(text);
const open = async (address: string, text: string): Promise<HTMLElement> => {
  window.history.replaceState(null, '', address);
  render(<DiscoveryPage />);
  await waitFor(() => expect(desktop().getAllByText(starting(text)).length).toBeGreaterThan(0));
  return rowOf(text);
};
const rowOf = (text: string): HTMLElement => desktop().getAllByText(starting(text))[0].closest('tr')!;

const heads = () => desktop().getAllByRole('columnheader').map((head) => head.textContent).filter(Boolean);

describe('the columns that a narrow window shows first', () => {
  it('are the event and its state in the network changes', async () => {
    await open('/discovery#changes', 'host-new');
    expect(heads()).toEqual(['Event', 'Status', 'Profile', 'Detected', 'Linked Device', 'Row actions']);
  });

  it('are the schedule and the known assets in the baselines', async () => {
    await open('/discovery#baselines', '10.0.0.0/24');
    expect(heads()).toEqual(['Subnet', 'Schedule', 'Known assets', 'Site', 'Last scan', 'Row actions']);
  });
});

describe('Discovery profiles', () => {
  const ACTIONS = ['View jobs', 'Run now', 'Edit profile', 'Delete profile'];

  it('reads all profiles in one request', async () => {
    await open('/discovery#profiles', 'HQ sweep');
    expect(sent().filter((line) => line.includes('/discovery/profiles'))).toEqual(['GET /discovery/profiles']);
  });

  it.each([
    ['who may only read', ['devices:read'], ['View jobs']],
    ['who may run', ['devices:read', 'devices:execute'], ['View jobs', 'Run now']],
    ['who may change', ['devices:read', 'devices:write'], ['View jobs', 'Edit profile', 'Delete profile']],
  ])('offers to a person %s', async (_who, permissions, names) => {
    granted = permissions;
    expect(offered(await open('/discovery#profiles', 'HQ sweep'), ACTIONS)).toEqual(names);
  });

  it('Run now starts the scan and opens the jobs of the profile', async () => {
    fireEvent.click(actionIn(await open('/discovery#profiles', 'HQ sweep'), 'Run now')!);
    await waitFor(() => expect(window.location.hash).toMatch(/^#jobs&/));
    await waitFor(() => expect(desktop().queryAllByText(/^Scan /)).toHaveLength(7));
    expect(rowOf('Scan going')).toBeInTheDocument();
    expect(desktop().queryByText('Scan lab')).toBeNull();
    expect(sent()).toContain('POST /discovery/scan');
    expect(bodyOf('/discovery/scan')).toEqual({ profileId: PROFILE });
  });

  it('Edit reads the whole profile and opens the form', async () => {
    fireEvent.click(actionIn(await open('/discovery#profiles', 'HQ sweep'), 'Edit profile')!);
    expect(await screen.findByRole('dialog', { name: 'Edit Discovery Profile' })).toBeInTheDocument();
    expect(sent()).toContain(`GET /discovery/profiles/${PROFILE}`);
  });

  it('Delete asks, naming the profile and its jobs, before it deletes', async () => {
    fireEvent.click(actionIn(await open('/discovery#profiles', 'HQ sweep'), 'Delete profile')!);
    expect(await screen.findByText('Delete profile "HQ sweep"? This will also remove all associated scan jobs.')).toBeInTheDocument();
    expect(sent().some((line) => line.startsWith('DELETE'))).toBe(false);
    fireEvent.click(screen.getByTestId('discovery-profile-delete-confirm'));
    await waitFor(() => expect(sent()).toContain(`DELETE /discovery/profiles/${PROFILE}`));
  });
});

describe('Discovery jobs', () => {
  const ACTIONS = ['Cancel job', 'Assets'];

  it('reads all jobs in one request', async () => {
    await open('/discovery#jobs', 'Scan done');
    expect(sent().filter((line) => line.includes('/discovery/jobs'))).toEqual(['GET /discovery/jobs']);
  });

  it('offers Cancel while a scan is waiting for its agent or running, and the assets of a scan that found some', async () => {
    await open('/discovery#jobs', 'Scan done');
    expect(Object.fromEntries(jobs.map(({ id, profileName }) => [id, offered(rowOf(profileName), ACTIONS)]))).toEqual({
      waiting: [], planned: ['Cancel job'], going: ['Cancel job'], done: ['Assets'], none: [], broken: [], stopped: [], lab: [],
    });
  });

  it('offers no Cancel to a person who may not run scans', async () => {
    granted = ['devices:read', 'devices:write'];
    expect(offered(await open('/discovery#jobs', 'Scan going'), ACTIONS)).toEqual([]);
  });

  it('Cancel asks, naming the scan, before it cancels', async () => {
    fireEvent.click(actionIn(await open('/discovery#jobs', 'Scan going'), 'Cancel job')!);
    expect(await screen.findByText(/The scan of "Scan going" is marked as cancelled/)).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('discovery-job-cancel-confirm'));
    await waitFor(() => expect(sent()).toContain('POST /discovery/jobs/going/cancel'));
  });

  it('a job links to its profile', async () => {
    const row = await open('/discovery#jobs', 'Scan done');
    fireEvent.click(within(row).getByRole('link', { name: 'Scan done' }));
    await waitFor(() => expect(desktop().getByText('HQ sweep')).toBeInTheDocument());
    expect(window.location.hash).toMatch(/^#profiles&/);
  });
});

describe('Network baselines', () => {
  const ACTIONS = ['Changes', 'Run now', 'Edit', 'Delete'];

  it('reads the baselines of the organization, and of the site in the address', async () => {
    await open(`/discovery#baselines/site/${SITE}`, '10.0.0.0/24');
    expect(readsOf('/network/baselines').map(String)).toEqual([`orgId=org-1&siteId=${SITE}&limit=200`]);
  });

  it('offers a person who may only read the changes alone', async () => {
    granted = ['devices:read', 'devices:execute'];
    expect(offered(await open('/discovery#baselines', '10.0.0.0/24'), ACTIONS)).toEqual(['Changes']);
    cleanup();
    granted = ['devices:read', 'devices:write'];
    expect(offered(await open('/discovery#baselines', '10.0.0.0/24'), ACTIONS)).toEqual(ACTIONS);
  });

  it('Run now starts a scan', async () => {
    fireEvent.click(actionIn(await open('/discovery#baselines', '10.0.0.0/24'), 'Run now')!);
    await waitFor(() => expect(sent()).toContain(`POST /network/baselines/${BASELINE}/scan`));
    expect(await screen.findByText('Scan queued.')).toBeInTheDocument();
  });

  it('Edit fills the form and saves the schedule and the alerts', async () => {
    fireEvent.click(actionIn(await open('/discovery#baselines', '10.0.0.0/24'), 'Edit')!);
    fireEvent.click(await screen.findByRole('button', { name: 'Save Baseline Settings' }));
    await waitFor(() => expect(sent()).toContain(`PATCH /network/baselines/${BASELINE}`));
    expect(bodyOf(`/network/baselines/${BASELINE}`)).toEqual({
      scanSchedule: { enabled: true, intervalHours: 4 },
      alertSettings: { newDevice: true, disappeared: true, changed: true, rogueDevice: false },
    });
  });

  it('Delete asks, naming the network and the changes that go with it', async () => {
    fireEvent.click(actionIn(await open('/discovery#baselines', '10.0.0.0/24'), 'Delete')!);
    expect(await screen.findByText('Are you sure you want to delete baseline 10.0.0.0/24? Associated change events will also be deleted. This action cannot be undone.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Delete Baseline' }));
    await waitFor(() => expect(sent()).toContain(`DELETE /network/baselines/${BASELINE}?deleteChanges=true`));
  });

  it('Changes opens the changes of the baseline', async () => {
    fireEvent.click(actionIn(await open('/discovery#baselines', '10.0.0.0/24'), 'Changes')!);
    await waitFor(() => expect(readsOf('/network/changes').at(-1)?.get('baselineId')).toBe(BASELINE));
  });
});

describe('Network changes', () => {
  const ACTIONS = ['Details', 'Acknowledge', 'Link'];

  it.each([
    ['who may only read', ['devices:read', 'alerts:read'], ['Details']],
    ['who may acknowledge', ['devices:read', 'alerts:acknowledge'], ['Details', 'Acknowledge']],
    ['who may change devices', ['devices:read', 'devices:write'], ['Details', 'Link']],
  ])('offers to a person %s', async (_who, permissions, names) => {
    granted = permissions;
    expect(offered(await open('/discovery#changes', 'host-new'), ACTIONS)).toEqual(names);
  });

  it('only a person who may acknowledge can tick', async () => {
    granted = ['devices:read', 'devices:write'];
    expect(within(await open('/discovery#changes', 'host-new')).queryByRole('checkbox')).toBeNull();
  });

  it('Acknowledge in the row sends the one event without a note', async () => {
    fireEvent.click(actionIn(await open('/discovery#changes', 'host-new'), 'Acknowledge')!);
    await waitFor(() => expect(sent()).toContain('POST /network/changes/new/acknowledge'));
    expect(bodyOf('/network/changes/new/acknowledge')).toEqual({});
  });

  it('Link opens the event at its device', async () => {
    fireEvent.click(actionIn(await open('/discovery#changes', 'host-new'), 'Link')!);
    expect(within(await screen.findByRole('dialog')).getByTestId('network-change-link')).toBeInTheDocument();
  });

  it('the ticked events are acknowledged in one request', async () => {
    fireEvent.click(within(await open('/discovery#changes', 'host-new')).getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: /^Acknowledge( Selected)?$/ }));
    const question = screen.queryByRole('dialog');
    if (question) fireEvent.click(within(question).getByRole('button', { name: /^Acknowledge/ }));
    await waitFor(() => expect(sent()).toContain('POST /network/changes/bulk-acknowledge'));
    expect(bodyOf('/network/changes/bulk-acknowledge')).toEqual({ eventIds: ['new'] });
  });
});

describe('The addresses that lead to the lists', () => {
  const since = '2026-07-01T08:30:00.000Z';

  it.each([
    ['#changes', 'orgId=org-1&acknowledged=false'],
    [`#changes/site/${SITE}`, `orgId=org-1&siteId=${SITE}&acknowledged=false`],
    ['#changes&changes.ack=all', 'orgId=org-1'],
    ['#changes&changes.ack=true', 'orgId=org-1&acknowledged=true'],
    ['#changes&changes.ack=nonsense', 'orgId=org-1&acknowledged=false'],
    ['#changes&changes.type=rogue_device', 'orgId=org-1&eventType=rogue_device&acknowledged=false'],
    ['#changes&changes.type=nonsense', 'orgId=org-1&acknowledged=false'],
    [`#changes&changes.profile=${PROFILE}`, `orgId=org-1&profileId=${PROFILE}&acknowledged=false`],
    [`#changes&changes.since=${since}`, `orgId=org-1&acknowledged=false&since=${encodeURIComponent(since)}`],
    ['#changes&changes.since=yesterday', 'orgId=org-1&acknowledged=false'],
    [`#changes&changes.baseline=${BASELINE}&changes.ack=all`, `orgId=org-1&baselineId=${BASELINE}`],
    [`#changes/site/${SITE}&changes.baseline=${BASELINE}`, `orgId=org-1&siteId=${SITE}&baselineId=${BASELINE}&acknowledged=false`],
  ])('%s reads the same changes', async (hash, query) => {
    await open(`/discovery${hash}`, 'host-new');
    expect(readsOf('/network/changes').map(String)).toEqual([`${query}&limit=200`]);
  });

  it.each([
    ['#jobs', 8], ['#jobs&jobs.status=completed', 2], ['#jobs&jobs.status=nonsense', 8],
    [`#jobs&jobs.profile=${PROFILE}`, 7], ['#jobs&jobs.subnet=10.0.0.0/24', 7], ['#jobs&jobs.subnet=10.0.0.0/24&jobs.status=failed', 1],
  ])('%s shows %i jobs', async (hash, count) => {
    window.history.replaceState(null, '', `/discovery${hash}`);
    render(<DiscoveryPage />);
    await waitFor(() => expect(desktop().queryAllByText(/^Scan /)).toHaveLength(count));
  });

  it(`#profiles&profiles.profile=<id> shows the one profile, also under its site`, async () => {
    await open(`/discovery#profiles/site/${SITE}&profiles.profile=${PROFILE}`, 'HQ sweep');
    expect(desktop().getAllByText('HQ sweep')).toHaveLength(1);
  });

  it('the command palette opens each list', async () => {
    const shows: Record<string, string> = { profiles: 'HQ sweep', jobs: 'Scan done', baselines: '10.0.0.0/24', changes: 'host-new' };
    const links = PALETTE_VIEWS.map(({ href }) => href).filter((href) => /^\/discovery#(profiles|jobs|baselines|changes)$/.test(href));
    expect(links.map((href) => href.split('#')[1]).sort()).toEqual(['baselines', 'changes', 'jobs', 'profiles']);
    for (const href of links) {
      await open(href, shows[href.split('#')[1]]);
      cleanup();
    }
  });

  it('a linked device of a change opens the device', async () => {
    const route = vi.mocked(fetchWithAuth).getMockImplementation()!;
    vi.mocked(fetchWithAuth).mockImplementation(async (url, init) => (String(url).startsWith('/network/changes?')
      ? res({ data: [change('new', { linkedDeviceId: DEVICE, assetId: 'asset-1' })], pagination: { total: 1 } })
      : route(url, init)));
    const row = await open('/discovery#changes', 'host-new');
    expect([...row.querySelectorAll('a')].map((a) => a.getAttribute('href'))).toEqual(['/devices/network/asset-1', `/devices/${DEVICE}`]);
  });
});

describe('Another organization', () => {
  afterEach(() => { orgStoreState.currentOrgId = 'org-1'; });

  it('does not find the note that was written for the changes of the former one', async () => {
    const ask = async () => {
      fireEvent.click(within(rowOf('host-new')).getByRole('checkbox'));
      fireEvent.click(screen.getByTestId('network-changes-bulk-action-acknowledge'));
      return within(await screen.findByRole('dialog')).getByRole('textbox');
    };
    window.history.replaceState(null, '', '/discovery#changes');
    const { rerender } = render(<DiscoveryPage />);
    await waitFor(() => expect(desktop().getAllByText(starting('host-new')).length).toBeGreaterThan(0));
    fireEvent.change(await ask(), { target: { value: 'for the first one' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    orgStoreState.currentOrgId = 'org-2';
    rerender(<DiscoveryPage />);
    await waitFor(() => expect(readsOf('/network/changes').at(-1)?.get('orgId')).toBe('org-2'));
    await waitFor(() => expect(desktop().getAllByText(starting('host-new')).length).toBeGreaterThan(0));
    expect(await ask()).toHaveValue('');
  });
});
