import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Same deterministic UA as AddDeviceModal.test.tsx: the installer tab is the default.
Object.defineProperty(window.navigator, 'userAgent', {
  configurable: true,
  value: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 jsdom/test',
});

import AddDeviceModal from './AddDeviceModal';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { navigateTo } from '@/lib/navigation';
import { TRUST_DENIED_EVENT } from '@/lib/trustProbation';
import type { DeviceLiveEvent, DeviceLiveSource } from './list/DeviceListView';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: Object.assign(
    (selector: (state: { user: null }) => unknown) => selector({ user: null }),
    { getState: () => ({ user: null }) },
  ),
}));
vi.mock('../../stores/orgStore', () => ({ useOrgStore: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);

const ORG_A = { id: 'org-a', name: 'Alpha', status: 'active' };
const ORG_B = { id: 'org-b', name: 'Beta', status: 'trial' };
const ORG_OFF = { id: 'org-off', name: 'Closed', status: 'suspended' };
const SITE_A = { id: 'site-a', orgId: 'org-a', name: 'Alpha HQ' };
const SITE_A2 = { id: 'site-a2', orgId: 'org-a', name: 'Alpha Yard' };
const SITE_B = { id: 'site-b', orgId: 'org-b', name: 'Beta HQ' };

const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, json: async () => payload }) as unknown as Response;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

function setStore(overrides: Record<string, unknown> = {}) {
  vi.mocked(useOrgStore).mockReturnValue({
    currentOrgId: null,
    allOrgs: true,
    organizations: [ORG_A, ORG_B, ORG_OFF],
    organizationsLoaded: true,
    sites: [],
    enrollmentDefaults: null,
    isLoading: false,
    error: null,
    fetchSites: vi.fn(),
    ...overrides,
  } as never);
}

const atOrgA = { currentOrgId: 'org-a', allOrgs: false, sites: [SITE_A, SITE_A2] };

type Handler = (url: string, init: Record<string, unknown>) => Response | Promise<Response> | undefined;
function routeFetch(handler: Handler = () => undefined) {
  fetchMock.mockImplementation(async (input, init) => {
    const url = String(input);
    const answer = handler(url, (init ?? {}) as Record<string, unknown>);
    if (answer) return answer;
    if (url.startsWith('/orgs/sites?organizationId=org-a&')) return json({ data: [SITE_A2, SITE_A] });
    if (url.startsWith('/orgs/sites?organizationId=org-b&')) return json({ data: [SITE_B] });
    if (url === '/devices/onboarding-token') {
      return json({ token: 'tok_1', maxUsage: 1, siteId: JSON.parse(String(init?.body)).siteId, expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
    }
    if (url === '/enrollment-keys/add-device-parent') return json({ id: 'parent-1', reused: true });
    return json({}, 404);
  });
}

const siteReads = () => fetchMock.mock.calls.map(([u]) => String(u)).filter((u) => u.startsWith('/orgs/sites'));
const orgSelect = () => screen.getByTestId('add-device-org') as HTMLSelectElement;
const siteSelect = () => screen.getByTestId('installer-site') as HTMLSelectElement;
const pickOrg = (id: string) => fireEvent.change(orgSelect(), { target: { value: id } });

function liveSource() {
  const listeners = new Set<(event: DeviceLiveEvent) => void>();
  const source: DeviceLiveSource = {
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
  const enrolled = (deviceId: string, hostname: string, orgId: string, siteId?: string) =>
    act(() => {
      const event = { type: 'device.enrolled', orgId, ...(siteId ? { siteId } : {}), payload: { deviceId, hostname } };
      listeners.forEach((l) => l(event));
    });
  return { source, listeners, enrolled };
}

beforeEach(() => {
  vi.clearAllMocks();
  window.sessionStorage.clear();
  setStore();
  routeFetch();
  global.fetch = vi.fn().mockResolvedValue({ text: async () => '' }) as never;
});

afterEach(() => { vi.useRealTimers(); });

describe('AddDeviceModal with "All organizations" chosen', () => {
  it('asks for the organization, not for a site to be created, and offers only organizations that can take devices', () => {
    render(<AddDeviceModal isOpen onClose={vi.fn()} />);
    expect(screen.queryByText(/No sites available/)).toBeNull();
    expect(screen.getByLabelText('Organization')).toBe(orgSelect());
    expect(orgSelect().value).toBe('');
    expect([...orgSelect().options].map((o) => o.value)).toEqual(['', 'org-a', 'org-b']);
    expect(screen.queryByTestId('installer-site')).toBeNull();
    expect(siteReads()).toEqual([]);
  });

  it('reads the sites of the chosen organization and names it in the title', async () => {
    render(<AddDeviceModal isOpen onClose={vi.fn()} />);
    pickOrg('org-a');
    await waitFor(() => expect([...siteSelect().options].map((o) => o.text)).toEqual(['Alpha HQ', 'Alpha Yard']));
    expect(screen.getByRole('dialog', { name: 'Add New Device to Alpha' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Add New Device to Alpha' })).toBeInTheDocument();
  });

  it('an answer that arrives late for the former organization never fills the list', async () => {
    const late = deferred<Response>();
    routeFetch((url) => (url.startsWith('/orgs/sites?organizationId=org-a&') ? late.promise : undefined));
    render(<AddDeviceModal isOpen onClose={vi.fn()} />);
    pickOrg('org-a');
    pickOrg('org-b');
    await waitFor(() => expect(siteSelect().value).toBe('site-b'));
    await act(async () => { late.resolve(json({ data: [SITE_A] })); });
    expect([...siteSelect().options].map((o) => o.value)).toEqual(['site-b']);
  });

  it('a changed organization never leaves the former site selected', async () => {
    const pending = deferred<Response>();
    routeFetch((url) => (url.startsWith('/orgs/sites?organizationId=org-b&') ? pending.promise : undefined));
    render(<AddDeviceModal isOpen onClose={vi.fn()} />);
    fireEvent.click(screen.getByTestId('tab-cli'));
    pickOrg('org-a');
    await waitFor(() => expect(screen.getByTestId('cli-regenerate-token')).toBeEnabled());
    pickOrg('org-b');
    expect(screen.getByTestId('cli-regenerate-token')).toBeDisabled();
    await act(async () => { pending.resolve(json({ data: [SITE_B] })); });
    expect(screen.getByTestId('cli-regenerate-token')).toBeEnabled();
  });

  it('a failed read says so and Retry reads again', async () => {
    let fail = true;
    routeFetch((url) => (url.startsWith('/orgs/sites') && fail ? json({}, 500) : undefined));
    render(<AddDeviceModal isOpen onClose={vi.fn()} />);
    pickOrg('org-a');
    await screen.findByText(/Couldn't load sites/);
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(siteSelect().value).toBe('site-a'));
  });

  it('asks the server for a token and a key in the chosen organization', async () => {
    render(<AddDeviceModal isOpen onClose={vi.fn()} />);
    pickOrg('org-b');
    await waitFor(() => expect(siteSelect().value).toBe('site-b'));
    // The list shows its first site before the page has chosen it.
    await waitFor(() => expect(screen.getByTestId('generate-link')).toBeEnabled());
    fireEvent.click(screen.getByTestId('generate-link'));
    await waitFor(() => expect(fetchMock.mock.calls.some(([u]) => String(u).includes('/installer-link'))).toBe(true));
    const parent = fetchMock.mock.calls.find(([u]) => u === '/enrollment-keys/add-device-parent')!;
    expect(JSON.parse(String(parent[1]?.body))).toEqual({ siteId: 'site-b', orgId: 'org-b' });

    fireEvent.click(screen.getByTestId('tab-cli'));
    fireEvent.click(screen.getByTestId('cli-regenerate-token'));
    await screen.findByTestId('cli-command');
    const token = fetchMock.mock.calls.find(([u]) => u === '/devices/onboarding-token')!;
    expect(token[1]).toMatchObject({ orgIdOverride: 'org-b' });
  });

  it('uses the enrollment defaults of the chosen organization', async () => {
    routeFetch((url) => (url.startsWith('/orgs/sites?organizationId=org-b&')
      ? json({ data: [SITE_B], enrollmentDefaults: { ttlMinutes: 60, deviceCount: 7, maxTtlMinutes: 1440 } })
      : undefined));
    render(<AddDeviceModal isOpen onClose={vi.fn()} />);
    pickOrg('org-b');
    await waitFor(() => expect((screen.getByTestId('device-count') as HTMLInputElement).value).toBe('7'));
    expect((screen.getByTestId('link-ttl') as HTMLSelectElement).value).toBe('60');
  });

  it('asks again after the window was closed', async () => {
    const view = render(<AddDeviceModal isOpen onClose={vi.fn()} />);
    pickOrg('org-a');
    await waitFor(() => expect(siteSelect().value).toBe('site-a'));
    view.rerender(<AddDeviceModal isOpen={false} onClose={vi.fn()} />);
    view.rerender(<AddDeviceModal isOpen onClose={vi.fn()} />);
    expect(orgSelect().value).toBe('');
  });

  it('without an organization that can take devices it does not ask for a site', () => {
    setStore({ organizations: [ORG_OFF] });
    render(<AddDeviceModal isOpen onClose={vi.fn()} />);
    expect(screen.queryByText(/No sites available/)).toBeNull();
    expect(screen.getByText(/no active organization/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open Organizations' })).toHaveAttribute('href', '/organizations');
  });

  it('organizations that could not be read are read again with Retry; a refusal offers none', () => {
    const fetchOrganizations = vi.fn();
    setStore({ organizations: [], organizationsLoaded: false, organizationsFailure: 'failed', fetchOrganizations });
    const view = render(<AddDeviceModal isOpen onClose={vi.fn()} />);
    expect(screen.getByText(/Couldn't load your organizations/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(fetchOrganizations).toHaveBeenCalledTimes(1);
    setStore({ organizations: [], organizationsLoaded: false, organizationsFailure: 'denied', fetchOrganizations });
    view.rerender(<AddDeviceModal isOpen onClose={vi.fn()} />);
    expect(screen.getByText(/Couldn't load your organizations/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('the number and expiry of a command wait for the site, so that its defaults overwrite nothing', async () => {
    render(<AddDeviceModal isOpen onClose={vi.fn()} />);
    fireEvent.click(screen.getByTestId('tab-cli'));
    expect(screen.getByTestId('cli-device-count')).toBeDisabled();
    expect(screen.getByTestId('cli-link-ttl')).toBeDisabled();
    pickOrg('org-a');
    await waitFor(() => expect(screen.getByTestId('cli-device-count')).toBeEnabled());
    expect(screen.getByTestId('cli-link-ttl')).toBeEnabled();
  });

  it('with one organization nothing is asked', async () => {
    setStore({ organizations: [ORG_A, ORG_OFF] });
    render(<AddDeviceModal isOpen onClose={vi.fn()} />);
    await waitFor(() => expect(siteSelect().value).toBe('site-a'));
    expect(screen.queryByTestId('add-device-org')).toBeNull();
    expect(screen.getByRole('heading', { name: 'Add New Device to Alpha' })).toBeInTheDocument();
  });

  it('with an organization in the header nothing is asked and the sites of the store are used', () => {
    setStore(atOrgA);
    render(<AddDeviceModal isOpen onClose={vi.fn()} />);
    expect(screen.queryByTestId('add-device-org')).toBeNull();
    expect(siteSelect().value).toBe('site-a');
    expect(siteReads()).toEqual([]);
    expect(screen.getByRole('heading', { name: 'Add New Device to Alpha' })).toBeInTheDocument();
  });
});

describe('AddDeviceModal while the company is still being verified', () => {
  const denial = { error: 'TRUST_PROBATION', capability: 'installer_distribute', reason: 'probation_default_deny', reviewRequested: false, meetingUrl: null };
  const heard = vi.fn((event: Event) => event.preventDefault());
  beforeEach(() => { setStore(atOrgA); window.addEventListener(TRUST_DENIED_EVENT, heard); });
  afterEach(() => window.removeEventListener(TRUST_DENIED_EVENT, heard));

  it.each([
    ['the command', '/devices/onboarding-token', () => { fireEvent.click(screen.getByTestId('tab-cli')); fireEvent.click(screen.getByTestId('cli-regenerate-token')); }],
    ['Generate link', '/installer-link', () => fireEvent.click(screen.getByTestId('generate-link'))],
    ['the download', '/installer/windows', () => fireEvent.click(screen.getAllByRole('button', { name: /Download Installer/ }).at(-1)!)],
  ])('%s: a sentence instead of the code, and the page\'s notice opens', async (_name, path, press) => {
    routeFetch((url) => (url.includes(path) ? json(denial, 403) : undefined));
    render(<AddDeviceModal isOpen onClose={vi.fn()} />);
    press();
    expect(await screen.findByText(/still being verified.*Close this window/)).toBeInTheDocument();
    expect(screen.queryByText(/TRUST_PROBATION/)).toBeNull();
    expect(heard).toHaveBeenCalledTimes(1);
  });

  it('a restricted account gets its own sentence; without the notice none is promised', async () => {
    window.removeEventListener(TRUST_DENIED_EVENT, heard);
    routeFetch((url) => (url === '/devices/onboarding-token' ? json({ ...denial, error: 'TRUST_RESTRICTED' }, 403) : undefined));
    render(<AddDeviceModal isOpen onClose={vi.fn()} />);
    fireEvent.click(screen.getByTestId('tab-cli'));
    fireEvent.click(screen.getByTestId('cli-regenerate-token'));
    expect(await screen.findByText(/under review/)).toBeInTheDocument();
    expect(screen.queryByText(/Close this window/)).toBeNull();
  });
});

describe('AddDeviceModal when a device arrives', () => {
  const region = () => screen.getByTestId('add-device-arrivals');
  const arrived = () => within(region()).queryAllByRole('listitem').map((li) => li.textContent);

  it('names each device of this organization and site, once, with a link, on both tabs', () => {
    setStore(atOrgA);
    const live = liveSource();
    render(<AddDeviceModal isOpen onClose={vi.fn()} liveEvents={live.source} />);
    expect(region()).toHaveAttribute('role', 'status');
    expect(arrived()).toEqual([]);
    live.enrolled('d1', 'PC-1', 'org-a', 'site-a');
    live.enrolled('d1', 'PC-1', 'org-a', 'site-a');
    live.enrolled('d2', 'PC-2', 'org-a');
    live.enrolled('d3', 'PC-3', 'org-b', 'site-b');
    live.enrolled('d4', 'PC-4', 'org-a', 'site-a2');
    expect(arrived()).toEqual(['PC-2 is connected', 'PC-1 is connected']);
    fireEvent.click(screen.getByTestId('tab-cli'));
    expect(arrived()).toHaveLength(2);
    const link = within(region()).getByRole('link', { name: 'PC-1' });
    expect(link).toHaveAttribute('href', '/devices/d1');
    fireEvent.click(link);
    expect(navigateTo).toHaveBeenCalledWith('/devices/d1');
  });

  it.each(['tab-installer', 'tab-cli'])('says so above the steps of %s, where the person is looking', (tab) => {
    setStore(atOrgA);
    const live = liveSource();
    render(<AddDeviceModal isOpen onClose={vi.fn()} liveEvents={live.source} />);
    fireEvent.click(screen.getByTestId(tab));
    live.enrolled('d1', 'PC-1', 'org-a', 'site-a');
    const firstControl = [...screen.getByRole('dialog').querySelectorAll('select, input')][0]!;
    expect(region().compareDocumentPosition(screen.getByTestId(tab))).toBe(Node.DOCUMENT_POSITION_PRECEDING);
    expect(region().compareDocumentPosition(firstControl)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it('with no organization chosen yet it claims no device', () => {
    const live = liveSource();
    render(<AddDeviceModal isOpen onClose={vi.fn()} liveEvents={live.source} />);
    live.enrolled('d1', 'PC-1', 'org-a', 'site-a');
    expect(arrived()).toEqual([]);
  });

  it('a closed window does not listen, and a reopened one starts empty', () => {
    setStore(atOrgA);
    const live = liveSource();
    const view = render(<AddDeviceModal isOpen onClose={vi.fn()} liveEvents={live.source} />);
    live.enrolled('d1', 'PC-1', 'org-a', 'site-a');
    view.rerender(<AddDeviceModal isOpen={false} onClose={vi.fn()} liveEvents={live.source} />);
    expect(live.listeners.size).toBe(0);
    view.rerender(<AddDeviceModal isOpen onClose={vi.fn()} liveEvents={live.source} />);
    expect(arrived()).toEqual([]);
  });

  async function mintToken() {
    fireEvent.click(screen.getByTestId('tab-cli'));
    fireEvent.click(screen.getByTestId('cli-regenerate-token'));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(screen.getByTestId('cli-command')).toBeInTheDocument();
  }
  const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

  it('some minutes after there is something to install, and only then, it says where to look', async () => {
    vi.useFakeTimers();
    setStore(atOrgA);
    render(<AddDeviceModal isOpen onClose={vi.fn()} liveEvents={liveSource().source} />);
    await wait(10 * 60_000);
    expect(screen.queryByTestId('add-device-nothing-yet')).toBeNull();
    await mintToken();
    await wait(5 * 60_000 - 1000);
    expect(screen.queryByTestId('add-device-nothing-yet')).toBeNull();
    await wait(1000);
    const hint = within(region()).getByTestId('add-device-nothing-yet');
    expect(hint).toHaveTextContent(/^Nothing yet\?/);
    expect(within(hint).getByRole('link')).toHaveAttribute('href', expect.stringMatching(/\/agents\/installation\/#verifying-installation$/));
  });

  it('a second download waits anew', async () => {
    vi.useFakeTimers();
    setStore(atOrgA);
    routeFetch((url) => (url.includes('/installer/windows')
      ? ({ ok: true, status: 200, headers: new Headers(), blob: async () => new Blob(['x']) } as unknown as Response)
      : undefined));
    global.URL.createObjectURL = vi.fn(() => 'blob:x');
    render(<AddDeviceModal isOpen onClose={vi.fn()} liveEvents={liveSource().source} />);
    fireEvent.click(screen.getAllByRole('button', { name: /Download Installer/ }).at(-1)!);
    await wait(0);
    await wait(5 * 60_000);
    expect(screen.getByTestId('add-device-nothing-yet')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Downloaded/ }));
    await wait(0);
    expect(screen.getByRole('button', { name: /Downloaded/ })).toBeInTheDocument();
    expect(screen.queryByTestId('add-device-nothing-yet')).toBeNull();
  });

  it('a device that arrived takes the hint away and prevents it', async () => {
    vi.useFakeTimers();
    setStore(atOrgA);
    const live = liveSource();
    render(<AddDeviceModal isOpen onClose={vi.fn()} liveEvents={live.source} />);
    await mintToken();
    await wait(5 * 60_000);
    expect(screen.getByTestId('add-device-nothing-yet')).toBeInTheDocument();
    live.enrolled('d1', 'PC-1', 'org-a', 'site-a');
    expect(screen.queryByTestId('add-device-nothing-yet')).toBeNull();
    expect(arrived()).toEqual(['PC-1 is connected']);
  });
});
