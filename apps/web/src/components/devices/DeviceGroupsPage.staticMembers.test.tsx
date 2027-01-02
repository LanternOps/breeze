import '@/lib/i18n';

import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import DeviceGroupsPage from './DeviceGroupsPage';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { showToast } from '../shared/Toast';
import { deviceGroupDevicesHref } from './list/devicesHref';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../stores/auth')>(),
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../../hooks/useFilterPreview', () => ({
  useFilterPreview: () => ({ preview: null, loading: false, error: undefined, refresh: vi.fn() }),
}));

const mockFetch = vi.mocked(fetchWithAuth);
const mockToast = vi.mocked(showToast);
const json = (body: unknown, status = 200) =>
  ({ ok: status >= 200 && status < 300, status, json: async () => body }) as unknown as Response;

const DROP_HERE = /Drop devices here/;
const LISTED = [
  { id: 'd1', hostname: 'web-01', displayName: 'Front desk', osType: 'windows' },
  { id: 'd2', hostname: 'db-01', osType: 'linux' },
];
const members = (rows: Array<{ id: string; hostname: string; displayName?: string; osType?: string }>) =>
  ({ data: rows.map(({ id, ...row }) => ({ deviceId: id, ...row })), total: rows.length });

const staticGroup = (id: string, name: string, deviceIds: string[], over: object = {}) =>
  ({ id, orgId: 'org-1', name, type: 'static', deviceCount: deviceIds.length, deviceIds, ...over });

let groups: unknown[];
let serve: (url: string, init?: RequestInit) => Response | Promise<Response> | undefined;

beforeEach(() => {
  vi.clearAllMocks();
  serve = () => undefined;
  window.history.replaceState(null, '', '/devices/groups');
  groups = [staticGroup('g1', 'Servers', ['d1', 'd2']), staticGroup('g2', 'Spares', [])];
  useAuthStore.setState({ user: { permissions: [{ resource: '*', action: '*' }] } as never });
  useOrgStore.setState({
    currentOrgId: 'org-1', allOrgs: false, organizationsLoaded: true, error: null,
    organizations: [{ id: 'org-1', partnerId: 'p-1', name: 'Customer One' } as never],
  });
  mockFetch.mockImplementation(async (url, init) => {
    const answer = await serve(String(url), init as RequestInit);
    if (answer) return answer;
    const path = String(url).split('?')[0];
    if (path === '/device-groups') return json({ data: groups, total: groups.length });
    if (path === '/devices') return json({ data: LISTED });
    return json({ data: [], total: 0 });
  });
});

const card = async (id: string) => within(await screen.findByTestId(`device-group-${id}`));
const writes = () => mockFetch.mock.calls
  .filter(([, init]) => ((init as RequestInit)?.method ?? 'GET') !== 'GET')
  .map(([url, init]) => `${(init as RequestInit).method} ${url}`);
const memberReads = () => mockFetch.mock.calls.filter(([url, init]) =>
  /^\/device-groups\/[^/]+\/devices$/.test(String(url)) && !(init as RequestInit)?.method).length;

describe('members of a static group', () => {
  it('moves a device to another group from its menu, without dragging', async () => {
    serve = (_url, init) => (init?.method === 'POST' || init?.method === 'DELETE') ? json({ data: {} }) : undefined;
    groups.push(staticGroup('g3', 'Of another customer', [], { orgId: 'org-2' }));
    render(<DeviceGroupsPage />);
    fireEvent.click(await (await card('g1')).findByRole('button', { name: 'Move Front desk to another group' }));
    expect(screen.getAllByRole('menuitem').map((el) => el.textContent)).toEqual(['Spares']);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Spares' }));
    await waitFor(() => expect(writes()).toEqual(['POST /device-groups/g2/devices', 'DELETE /device-groups/g1/devices/d1']));
    expect(await (await card('g2')).findByRole('link', { name: 'Front desk' })).toBeInTheDocument();
    expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ message: 'Front desk moved from Servers to Spares.' }));
  });

  it('gives every device its own actions, and nothing to a person who may only read', async () => {
    const { unmount } = render(<DeviceGroupsPage />);
    expect(await (await card('g1')).findByRole('button', { name: 'Actions for db-01' })).toBeInTheDocument();
    unmount();
    useAuthStore.setState({ user: { permissions: [{ resource: 'devices', action: 'read' }] } as never });
    render(<DeviceGroupsPage />);
    const servers = await card('g1');
    await servers.findByRole('link', { name: 'db-01' });
    expect(servers.queryByRole('button', { name: 'Actions for db-01' })).toBeNull();
    expect(servers.queryByRole('button', { name: /Move db-01/ })).toBeNull();
  });

  it.each([
    ['whose it is while groups of several customers are listed', 'org-2', 'Remove Front desk (web-01, Customer One)?'],
    ['only its name while one customer is listed', 'org-1', 'Remove Front desk (web-01)?'],
  ])('the question before a removal says %s', async (_name, otherOrg, asks) => {
    groups = [staticGroup('g1', 'Servers', ['d1']), staticGroup('g3', 'Others', [], { orgId: otherOrg })];
    serve = (url) => url === '/devices/d1'
      ? json({ id: 'd1', hostname: 'web-01', displayName: 'Front desk', osType: 'windows', status: 'online', orgId: 'org-1', orgName: 'Customer One' }) : undefined;
    render(<DeviceGroupsPage />);
    fireEvent.click(await (await card('g1')).findByRole('button', { name: 'Actions for Front desk' }));
    fireEvent.click(within(await screen.findByRole('menu')).getByRole('menuitem', { name: 'Remove' }));
    expect(await screen.findByRole('dialog')).toHaveTextContent(asks);
  });

  it('the number of devices opens the device list on that group, and the policy line says what it is', async () => {
    groups = [staticGroup('g1', 'Servers', ['d1', 'd2'], { policy: { id: 'p1', name: 'Baseline' } }), staticGroup('g2', 'Spares', [])];
    render(<DeviceGroupsPage />);
    const servers = await card('g1');
    expect(servers.getByRole('link', { name: '2 devices' })).toHaveAttribute('href', deviceGroupDevicesHref('g1'));
    expect(servers.getByText(/^Configuration policy:/)).toHaveTextContent('Configuration policy: Baseline');
    expect((await card('g2')).getByText('No configuration policy')).toBeInTheDocument();
  });

  it('an address that opens a group still does when the first read fails', async () => {
    window.history.replaceState(null, '', '/devices/groups#edit=g1');
    let failed = false;
    serve = (url) => {
      if (failed || !url.startsWith('/device-groups?')) return undefined;
      failed = true;
      return json({ error: 'down' }, 500);
    };
    render(<DeviceGroupsPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    expect(await screen.findByDisplayValue('Servers')).toBeInTheDocument();
    expect(window.location.hash).toBe('#edit=g1');
  });

  it('links every device to its page, by its display name', async () => {
    render(<DeviceGroupsPage />);
    const servers = await card('g1');
    expect(await servers.findByRole('link', { name: 'Front desk' })).toHaveAttribute('href', '/devices/d1');
    expect(servers.getByRole('link', { name: 'db-01' })).toHaveAttribute('href', '/devices/d2');
    // Everything was in the first read, so the group is not read by itself.
    expect(memberReads()).toBe(0);
  });

  it('says that it does not show every device yet, and reads the rest', async () => {
    groups = [staticGroup('g1', 'Servers', ['d1', 'far-1', 'far-2'])];
    let release = (_: Response) => {};
    serve = (url) => url === '/device-groups/g1/devices' ? new Promise<Response>((resolve) => { release = resolve; }) : undefined;
    render(<DeviceGroupsPage />);
    const servers = await card('g1');
    expect(await servers.findByText(/Showing 1 of 3 devices\. Reading the rest/)).toBeInTheDocument();
    expect(servers.queryByText(DROP_HERE)).not.toBeInTheDocument();
    await act(async () => release(json(members([
      { id: 'd1', hostname: 'web-01', displayName: 'Front desk' }, { id: 'far-1', hostname: 'far-one' }, { id: 'far-2', hostname: 'far-two' },
    ]))));
    expect(await servers.findByRole('link', { name: 'far-two' })).toHaveAttribute('href', '/devices/far-2');
    expect(servers.queryByText(/Showing/)).not.toBeInTheDocument();
  });

  it('shows a failed read with Retry, never the empty text', async () => {
    groups = [staticGroup('g1', 'Servers', ['far-1'])];
    let fail = true;
    serve = (url) => url !== '/device-groups/g1/devices' ? undefined
      : fail ? json({ error: 'Database is busy' }, 500) : json(members([{ id: 'far-1', hostname: 'far-one' }]));
    render(<DeviceGroupsPage />);
    const servers = await card('g1');
    expect(await servers.findByRole('alert')).toHaveTextContent('Database is busy');
    expect(servers.queryByText(DROP_HERE)).not.toBeInTheDocument();
    fail = false;
    fireEvent.click(servers.getByTestId('group-members-g1-error-retry'));
    expect(await servers.findByRole('link', { name: 'far-one' })).toBeInTheDocument();
  });

  it('treats an answer without a list as a failed read', async () => {
    groups = [staticGroup('g1', 'Servers', ['far-1'])];
    serve = (url) => url === '/device-groups/g1/devices' ? json({ unexpected: true }) : undefined;
    render(<DeviceGroupsPage />);
    expect(await (await card('g1')).findByTestId('group-members-g1-error')).toBeInTheDocument();
  });

  it('says how many are listed when the group has more than the person can see', async () => {
    groups = [staticGroup('g1', 'Servers', ['d1'], { deviceCount: 4 })];
    serve = (url) => url === '/device-groups/g1/devices' ? json(members([LISTED[0]!])) : undefined;
    render(<DeviceGroupsPage />);
    expect(await (await card('g1')).findByText('Showing 1 of 4 devices.')).toBeInTheDocument();
  });

  it('reads the members itself when the device list cannot be read', async () => {
    serve = (url) => url === '/devices' ? json({ error: 'no' }, 500)
      : url === '/device-groups/g1/devices' ? json(members(LISTED)) : undefined;
    render(<DeviceGroupsPage />);
    expect(await (await card('g1')).findByRole('link', { name: 'db-01' })).toBeInTheDocument();
  });

  it('invites to drop devices only in a group without any', async () => {
    render(<DeviceGroupsPage />);
    expect((await card('g2')).getByText(DROP_HERE)).toBeInTheDocument();
    expect((await card('g1')).queryByText(DROP_HERE)).not.toBeInTheDocument();
  });
});

describe('a large group', () => {
  const LARGE = Array.from({ length: 120 }, (_, i) => ({ id: `m${i}`, hostname: `pc-${String(i).padStart(3, '0')}` }));
  const shown = (id = 'g1') => screen.queryAllByTestId(new RegExp(`^group-member-${id}-m\\d+$`)).length;
  const toggle = (id = 'g1') => screen.getByTestId(`group-members-toggle-${id}`);

  beforeEach(() => {
    groups = [staticGroup('g1', 'Servers', LARGE.map(({ id }) => id)), staticGroup('g2', 'Spares', ['d1'])];
    serve = (url) => url === '/device-groups/g1/devices' ? json(members(LARGE)) : undefined;
  });

  it('shows and reads its members only after a press, 50 at a time, and says how many there are', async () => {
    render(<DeviceGroupsPage />);
    await (await card('g2')).findByRole('link', { name: 'Front desk' });
    expect(shown()).toBe(0);
    expect(memberReads()).toBe(0);
    expect(toggle()).toHaveTextContent('Show members (120)');
    expect(toggle()).toHaveAttribute('aria-expanded', 'false');

    fireEvent.click(toggle());
    await screen.findByTestId('group-member-g1-m0');
    expect(shown()).toBe(50);
    expect(memberReads()).toBe(1);
    expect(toggle()).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('Showing 50 of 120 devices.')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Show 50 more' }));
    expect(shown()).toBe(100);
    // The button that is pressed again and again goes with the last ones: the focus is on what came.
    expect(within(screen.getByTestId('group-member-g1-m50')).getByRole('link')).toHaveFocus();
    fireEvent.click(screen.getByRole('button', { name: 'Show 20 more' }));
    expect(shown()).toBe(120);
    expect(screen.queryByText(/^Showing/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Show \d+ more$/ })).not.toBeInTheDocument();
    expect(memberReads()).toBe(1);

    fireEvent.click(toggle());
    expect(shown()).toBe(0);
  });

  it('reads nothing when every device it shows is known already', async () => {
    serve = (url) => url === '/devices' ? json({ data: [LISTED[0], ...LARGE.slice(0, 60)] })
      : url === '/device-groups/g1/devices' ? json(members(LARGE)) : undefined;
    render(<DeviceGroupsPage />);
    await (await card('g2')).findByRole('link', { name: 'Front desk' });
    fireEvent.click(toggle());
    expect(shown()).toBe(50);
    expect(memberReads()).toBe(0);
    // The next fifty are not all known: they are read, and the focus goes on to them.
    const more = screen.getByRole('button', { name: 'Show 50 more' });
    more.focus();
    fireEvent.click(more);
    expect(shown()).toBe(60);
    await waitFor(() => expect(shown()).toBe(100));
    expect(memberReads()).toBe(1);
    expect(within(screen.getByTestId('group-member-g1-m50')).getByRole('link')).toHaveFocus();
  });

  it('stays open, with its devices, after one was moved to another group', async () => {
    let read = 0;
    serve = (url, init) => {
      if (init?.method) return json({ data: {} });
      if (url !== '/device-groups/g1/devices') return undefined;
      // A second read of the group would not answer: what is on screen has to stay.
      return ++read === 1 ? json(members(LARGE)) : new Promise<Response>(() => {});
    };
    render(<DeviceGroupsPage />);
    await card('g1');
    fireEvent.click(toggle());
    fireEvent.click(await screen.findByRole('button', { name: 'Move pc-003 to another group' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Spares' }));
    await waitFor(() => expect(writes()).toEqual(['POST /device-groups/g2/devices', 'DELETE /device-groups/g1/devices/m3']));
    await waitFor(() => expect(toggle()).toHaveTextContent('Hide members'));
    expect(screen.queryByTestId('group-member-g1-m3')).not.toBeInTheDocument();
    expect(screen.getByTestId('group-member-g1-m50')).toBeInTheDocument();
    expect(shown()).toBe(50);
  });

  it('a group of five shows them at once, and stays open when it gets a sixth', async () => {
    const ids = ['d1', 'd2', 'd3', 'd4', 'd5'];
    const known = ['d1', 'd2', 'd3', 'd4', 'd5', 'd6'].map((id) => ({ id, hostname: `host-${id}` }));
    groups = [staticGroup('g1', 'Servers', ids), staticGroup('g2', 'Spares', ['d6'])];
    serve = (url, init) => init?.method ? json({ data: {} }) : url === '/devices' ? json({ data: known }) : undefined;
    render(<DeviceGroupsPage />);
    expect(await screen.findByTestId('group-member-g1-d5')).toBeInTheDocument();
    expect(screen.queryByTestId('group-members-toggle-g1')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Move host-d6 to another group' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Servers' }));
    expect(await screen.findByTestId('group-member-g1-d6')).toBeInTheDocument();
    expect(toggle()).toHaveAttribute('aria-expanded', 'true');
  });

  it('an answer takes no device away that was shown before it', async () => {
    let answer = (_: Response) => {};
    // The page knows every second device, as its own read holds only the first ones of all customers.
    serve = (url) => url === '/devices' ? json({ data: [LISTED[0], ...LARGE.filter((_, i) => i % 2 === 0)] })
      : url === '/device-groups/g1/devices' ? new Promise<Response>((resolve) => { answer = resolve; }) : undefined;
    render(<DeviceGroupsPage />);
    await (await card('g2')).findByRole('link', { name: 'Front desk' });
    fireEvent.click(toggle());
    const before = screen.getAllByTestId(/^group-member-g1-m\d+$/).map((el) => el.dataset.testid);
    expect(before).toHaveLength(25);
    await waitFor(() => expect(memberReads()).toBe(1));
    answer(await json(members(LARGE)));
    await waitFor(() => expect(shown()).toBe(50));
    for (const id of before) expect(screen.getByTestId(id!)).toBeInTheDocument();
  });

  it('a device that the answer leaves out stays out, and the button counts the members of the answer', async () => {
    const seen = LARGE.slice(1, 71); // not m0, which the page's own read still has
    serve = (url) => url === '/devices' ? json({ data: [LISTED[0], LARGE[0]] })
      : url === '/device-groups/g1/devices' ? json(members(seen)) : undefined;
    render(<DeviceGroupsPage />);
    await (await card('g2')).findByRole('link', { name: 'Front desk' });
    fireEvent.click(toggle());
    await screen.findByTestId('group-member-g1-m1');
    const more = screen.getByRole('button', { name: 'Show 20 more' });
    fireEvent.click(more);
    expect(shown()).toBe(70);
    expect(screen.queryByTestId('group-member-g1-m0')).not.toBeInTheDocument();
    fireEvent.click(toggle());
    fireEvent.click(toggle());
    expect(shown()).toBe(50);
    expect(screen.queryByTestId('group-member-g1-m0')).not.toBeInTheDocument();
    expect(memberReads()).toBe(1);
  });

  it('the focus goes to Retry when the next devices could not be read', async () => {
    serve = (url) => url === '/devices' ? json({ data: [LISTED[0], ...LARGE.slice(0, 50)] })
      : url === '/device-groups/g1/devices' ? json({ error: 'Database is busy' }, 500) : undefined;
    render(<DeviceGroupsPage />);
    await (await card('g2')).findByRole('link', { name: 'Front desk' });
    fireEvent.click(toggle());
    const more = screen.getByRole('button', { name: 'Show 50 more' });
    more.focus();
    fireEvent.click(more);
    const error = await screen.findByTestId('group-members-g1-error');
    await waitFor(() => expect(within(error).getByRole('button')).toHaveFocus());
    expect(shown()).toBe(50);
  });

  it('keeps the members on screen beside the error when a new read of them fails', async () => {
    let later = false;
    serve = (url, init) => {
      if (init?.method === 'POST') return json({ data: {} });
      if (init?.method === 'DELETE') {
        // Only half of the move worked, so the groups are read again; one got a device meanwhile.
        later = true;
        groups = [staticGroup('g1', 'Servers', [...LARGE.map(({ id }) => id), 'new-1']), staticGroup('g2', 'Spares', ['d1', 'm1'])];
        return json({ error: 'Group is locked' }, 409);
      }
      if (url !== '/device-groups/g1/devices') return undefined;
      return later ? json({ error: 'Database is busy' }, 500) : json(members(LARGE));
    };
    render(<DeviceGroupsPage />);
    await card('g1');
    fireEvent.click(toggle());
    await screen.findByTestId('group-member-g1-m0');
    fireEvent.click(screen.getByRole('button', { name: 'Show 50 more' }));
    fireEvent.click(screen.getByRole('button', { name: 'Show 20 more' }));
    fireEvent.click(screen.getByRole('button', { name: 'Move pc-001 to another group' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Spares' }));
    expect(await screen.findByTestId('group-members-g1-error')).toHaveTextContent('Showing 120 of 121 devices. The rest could not be read.');
    expect(shown()).toBe(120);
  });
});

describe('what a group names is a link', () => {
  beforeEach(() => {
    groups = [
      staticGroup('g1', 'Servers', [], { policy: { id: 'pol-1', name: 'Baseline' } }),
      { id: 'pg', ownerScope: 'partner', orgId: null, name: 'Everywhere', type: 'dynamic', deviceCount: 0, evaluation: { state: 'current' }, filterConditions: { operator: 'AND', conditions: [] } },
    ];
  });

  it('names the organization of each group with all organizations in view', async () => {
    useOrgStore.setState({ currentOrgId: null, allOrgs: true });
    render(<DeviceGroupsPage />);
    expect((await card('g1')).getByRole('link', { name: 'Customer One' })).toHaveAttribute('href', '/organizations/org-1');
    expect((await card('pg')).queryByRole('link', { name: 'Customer One' })).not.toBeInTheDocument();
  });

  it('does not repeat the organization when only one is in view', async () => {
    render(<DeviceGroupsPage />);
    expect((await card('g1')).queryByText('Customer One')).not.toBeInTheDocument();
  });

  it('names it as text for a person who may not open organizations', async () => {
    useAuthStore.setState({ user: { permissions: [{ resource: 'devices', action: 'read' }] } as never });
    useOrgStore.setState({ currentOrgId: null, allOrgs: true });
    render(<DeviceGroupsPage />);
    const servers = await card('g1');
    expect(servers.getByText('Customer One')).toBeInTheDocument();
    expect(servers.queryByRole('link', { name: 'Customer One' })).not.toBeInTheDocument();
  });

  it('links the policy', async () => {
    render(<DeviceGroupsPage />);
    expect((await card('g1')).getByRole('link', { name: 'Baseline' })).toHaveAttribute('href', '/configuration-policies/pol-1');
  });

  it('names the policy as text for a person who may not open it', async () => {
    useAuthStore.setState({ user: { permissions: [{ resource: 'organizations', action: 'read' }] } as never });
    render(<DeviceGroupsPage />);
    const servers = await card('g1');
    expect(servers.getByText('Baseline')).toBeInTheDocument();
    expect(servers.queryByRole('link', { name: 'Baseline' })).not.toBeInTheDocument();
  });
});

describe('moving a device between groups', () => {
  const drag = async () => {
    render(<DeviceGroupsPage />);
    const chip = await screen.findByTestId('group-member-g1-d1');
    const store = new Map<string, string>();
    const dataTransfer = { setData: (k: string, v: string) => store.set(k, v), getData: (k: string) => store.get(k) ?? '' };
    fireEvent.dragStart(chip, { dataTransfer });
    const drop = screen.getByTestId('group-members-g2');
    fireEvent.dragOver(drop, { dataTransfer });
    fireEvent.drop(drop, { dataTransfer });
    return { dataTransfer, drop };
  };

  it('adds first, then removes, and says that it worked', async () => {
    serve = (_url, init) => init?.method ? json({ data: {} }) : undefined;
    await drag();
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith({
      type: 'success', message: 'Front desk moved from Servers to Spares.',
    }));
    expect(writes()).toEqual(['POST /device-groups/g2/devices', 'DELETE /device-groups/g1/devices/d1']);
    expect(screen.getByTestId('group-member-g2-d1')).toBeInTheDocument();
    expect(screen.queryByTestId('group-member-g1-d1')).not.toBeInTheDocument();
  });

  it('leaves the page as it was when the server refuses, with its message', async () => {
    serve = (_url, init) => init?.method === 'POST' ? json({ error: 'Some devices belong to another organization' }, 400) : undefined;
    await drag();
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'error', message: 'Some devices belong to another organization',
    })));
    expect(writes()).toEqual(['POST /device-groups/g2/devices']);
    expect(screen.getByTestId('group-member-g1-d1')).toBeInTheDocument();
    expect(screen.queryByTestId('group-member-g2-d1')).not.toBeInTheDocument();
  });

  it('says that the device is in both groups when only the removal is refused, and reads again', async () => {
    serve = (_url, init) => {
      if (init?.method === 'POST') {
        groups = [staticGroup('g1', 'Servers', ['d1', 'd2']), staticGroup('g2', 'Spares', ['d1'])];
        return json({ data: {} });
      }
      return init?.method === 'DELETE' ? json({ error: 'Group is locked' }, 409) : undefined;
    };
    await drag();
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'error', message: expect.stringMatching(/Front desk is now in Spares and still in Servers.*Group is locked/),
    })));
    expect(mockToast).toHaveBeenCalledTimes(1);
    expect(await screen.findByTestId('group-member-g2-d1')).toBeInTheDocument();
    expect(screen.getByTestId('group-member-g1-d1')).toBeInTheDocument();
  });

  it('says the result is not known when no answer came, reads again and does not repeat', async () => {
    serve = (_url, init) => { if (init?.method === 'POST') throw new TypeError('Failed to fetch'); return undefined; };
    await drag();
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'warning', message: expect.stringMatching(/not known/),
    })));
    expect(mockToast).toHaveBeenCalledTimes(1);
    expect(writes()).toEqual(['POST /device-groups/g2/devices']);
    await waitFor(() => expect(mockFetch.mock.calls.filter(([url]) => String(url).startsWith('/device-groups?'))).toHaveLength(2));
  });

  it('shows the error with Retry when the groups cannot be read again after a move without an answer', async () => {
    let lost = false;
    serve = (url, init) => {
      if (init?.method === 'POST') { lost = true; throw new TypeError('Failed to fetch'); }
      return lost && url.startsWith('/device-groups?') ? json({ error: 'Groups are down' }, 500) : undefined;
    };
    await drag();
    expect(await screen.findByText('Failed to fetch device groups')).toBeInTheDocument();
    lost = false;
    const reads = () => mockFetch.mock.calls.filter(([url]) => String(url).startsWith('/device-groups?')).length;
    const before = reads();
    await act(async () => { screen.getByRole('button', { name: /retry|try again/i }).click(); });
    expect(reads()).toBe(before + 1);
    expect(screen.queryByText('Failed to fetch device groups')).not.toBeInTheDocument();
  });

  it('counts a device that already left the first group as moved', async () => {
    serve = (_url, init) => init?.method === 'POST' ? json({ data: {} })
      : init?.method === 'DELETE' ? json({ error: 'Device is not a member of this group' }, 404) : undefined;
    await drag();
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' })));
    expect(mockToast).toHaveBeenCalledTimes(1);
    expect(await screen.findByTestId('group-member-g2-d1')).toBeInTheDocument();
  });

  it('sends one move for two quick drops', async () => {
    serve = (_url, init) => init?.method ? json({ data: {} }) : undefined;
    const { drop, dataTransfer } = await drag();
    fireEvent.drop(drop, { dataTransfer });
    await waitFor(() => expect(mockToast).toHaveBeenCalled());
    expect(writes().filter((call) => call.startsWith('POST'))).toHaveLength(1);
  });
});
