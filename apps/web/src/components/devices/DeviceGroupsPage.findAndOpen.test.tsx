import '@/lib/i18n';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import DeviceGroupsPage from './DeviceGroupsPage';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { showToast } from '../shared/Toast';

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
const json = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as unknown as Response;

type Row = { id: string; name: string; deviceCount?: number; ownerScope?: string; orgId?: string | null };
const group = ({ id, name, deviceCount = 0, ...rest }: Row) =>
  ({ id, name, type: 'static', deviceCount, deviceIds: [], orgId: 'org-1', ownerScope: 'organization', ...rest });
/** Twelve groups, newest first: "Group 12" … "Group 01", the higher the number the fewer devices. */
const TWELVE = Array.from({ length: 12 }, (_, i) => 12 - i)
  .map((n) => group({ id: `g${n}`, name: `Group ${String(n).padStart(2, '0')}`, deviceCount: 20 - n }));
const SERVERS = group({ id: 'g-servers', name: 'Web servers', deviceCount: 3 });
const KIOSKS = group({ id: 'g-kiosks', name: 'Kiosks', deviceCount: 30 });
const LAPTOPS = group({ id: 'g-laptops', name: 'Laptops', deviceCount: 9 });

let groups: unknown[] = [];
let usage: unknown = {};

beforeEach(() => {
  vi.clearAllMocks();
  window.history.replaceState(null, '', '/devices/groups');
  groups = [SERVERS, KIOSKS, LAPTOPS];
  usage = {};
  useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: '*', action: '*' }] } as never, preferencesUnread: false });
  useOrgStore.setState({
    currentOrgId: 'org-1', allOrgs: false, organizationsLoaded: true, error: null,
    organizations: [{ id: 'org-1', partnerId: 'p-1', name: 'Customer One' } as never],
  });
  mockFetch.mockImplementation(async (url, init) => {
    const path = String(url).split('?')[0]!;
    if (path === '/device-groups') return json({ data: groups, total: groups.length });
    if (path === '/device-groups/g-kiosks/usage') return json({ data: usage });
    if (path === '/device-groups/g-kiosks' && init?.method === 'DELETE') return json({ data: KIOSKS });
    return json({ data: [], total: 0 });
  });
});

const names = () => screen.getAllByRole('heading', { level: 2 }).map((heading) => heading.textContent);
const loaded = (name = 'Kiosks') => screen.findByRole('heading', { level: 2, name });
const follow = (hash: string) => act(() => {
  window.location.hash = hash;
  window.dispatchEvent(new HashChangeEvent('hashchange'));
});

describe('finding a group', () => {
  it('a search by name leaves the groups with that name, and is in the address', async () => {
    const user = userEvent.setup();
    render(<DeviceGroupsPage />);
    await loaded();
    await user.type(screen.getByRole('textbox', { name: 'Search groups by name' }), 'SERV{Enter}');
    expect(names()).toEqual(['Web servers']);
    expect(window.location.hash).toBe('#q=SERV');
  });

  it('a link with a search opens on it, and another filter leaves its words as they are', async () => {
    window.history.replaceState(null, '', '/devices/groups#q=web%20servers&page=2');
    groups = [...groups, group({ id: 'g-all', name: 'Web servers everywhere', ownerScope: 'partner', orgId: null })];
    const user = userEvent.setup();
    render(<DeviceGroupsPage />);
    await loaded('Web servers');
    expect(names()).toEqual(['Web servers', 'Web servers everywhere']);
    await user.click(screen.getByTestId('group-owner-filter-partner'));
    expect(names()).toEqual(['Web servers everywhere']);
    expect(screen.getByRole('textbox', { name: 'Search groups by name' })).toHaveValue('web servers');
    expect(window.location.hash).toBe('#q=web%20servers&owner=partner');
  });

  it('a search that finds nothing says so, and Clear filters brings every group back', async () => {
    window.history.replaceState(null, '', '/devices/groups#q=printer&owner=organization');
    const user = userEvent.setup();
    render(<DeviceGroupsPage />);
    await user.click(await screen.findByRole('button', { name: 'Clear filters' }));
    expect(names()).toHaveLength(3);
    expect(window.location.hash).toBe('');
  });

  it('sorts by name and by number of devices, and a reload keeps the order', async () => {
    const user = userEvent.setup();
    const { unmount } = render(<DeviceGroupsPage />);
    await loaded();
    expect(names()).toEqual(['Web servers', 'Kiosks', 'Laptops']);
    const sort = screen.getByRole('combobox', { name: 'Sort by' });
    await user.selectOptions(sort, 'Name, ascending');
    expect(names()).toEqual(['Kiosks', 'Laptops', 'Web servers']);
    await user.selectOptions(sort, 'Number of devices, descending');
    expect(names()).toEqual(['Kiosks', 'Laptops', 'Web servers']);
    await user.selectOptions(sort, 'Number of devices, ascending');
    expect(names()).toEqual(['Web servers', 'Laptops', 'Kiosks']);
    unmount();
    render(<DeviceGroupsPage />);
    await loaded();
    expect(names()).toEqual(['Web servers', 'Laptops', 'Kiosks']);
  });

  it('shows the groups in pages, with the page in the address; a search starts at the first page', async () => {
    groups = TWELVE;
    window.history.replaceState(null, '', '/devices/groups#size=10');
    const user = userEvent.setup();
    render(<DeviceGroupsPage />);
    await loaded('Group 12');
    expect(names()).toHaveLength(10);
    expect(screen.getByTestId('device-groups-pager-range')).toHaveTextContent('12');
    await user.click(screen.getByTestId('device-groups-pager-next'));
    expect(names()).toEqual(['Group 02', 'Group 01']);
    expect(window.location.hash).toContain('page=2');
    await user.type(screen.getByRole('textbox', { name: 'Search groups by name' }), 'group{Enter}');
    expect(names()).toHaveLength(10);
    expect(window.location.hash).not.toContain('page=');
  });

  it('with several pages the box ticks the groups on this page, and no group that is not on screen', async () => {
    groups = TWELVE;
    window.history.replaceState(null, '', '/devices/groups#size=10');
    const user = userEvent.setup();
    render(<DeviceGroupsPage />);
    await loaded('Group 12');
    await user.click(screen.getByRole('checkbox', { name: 'Select all on this page' }));
    expect(screen.getByText('10 groups selected')).toBeInTheDocument();
    await user.click(screen.getByTestId('device-groups-pager-next'));
    // The ticks of the first page stay, and the box speaks for this page.
    expect(screen.getByText('10 groups selected')).toBeInTheDocument();
    const box = screen.getByRole('checkbox', { name: 'Select all on this page' });
    expect(box).not.toBeChecked();
    await user.click(box);
    expect(screen.getByText('12 groups selected')).toBeInTheDocument();
    await user.click(box);
    expect(screen.getByText('10 groups selected')).toBeInTheDocument();
  });

  it('keeps the search box and its words while the groups are read again after a save', async () => {
    const user = userEvent.setup();
    render(<DeviceGroupsPage />);
    await loaded();
    const box = screen.getByRole('textbox', { name: 'Search groups by name' });
    await user.type(box, 'kio{Enter}');
    await user.click(screen.getByRole('button', { name: 'Edit' }));
    const reads = () => mockFetch.mock.calls.filter(([url]) => String(url).startsWith('/device-groups?includeMemberships')).length;
    const before = reads();
    await user.click(await screen.findByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(box).toBeInTheDocument();
    expect(box).toHaveValue('kio');
  });
});

it('closes the form at once after a save, and the late list does not close the one opened since', async () => {
  const user = userEvent.setup();
  render(<DeviceGroupsPage />);
  await loaded();
  const edit = (id: string) => user.click(within(screen.getByTestId(`device-group-${id}`)).getByRole('button', { name: 'Edit' }));
  await edit('g-kiosks');
  const save = await screen.findByRole('button', { name: 'Save changes' });
  let answer = () => {};
  const serve = mockFetch.getMockImplementation()!;
  mockFetch.mockImplementation(async (url, init) => {
    if (String(url).startsWith('/device-groups?')) await new Promise<void>((resolve) => { answer = resolve; });
    return serve(url, init);
  });
  await user.click(save);
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  await edit('g-laptops');
  const name = await screen.findByPlaceholderText('e.g. Production Linux');
  await act(async () => { answer(); });
  await act(async () => {});
  expect(name).toBeInTheDocument();
  expect(name).toHaveValue('Laptops');
});

describe('a link to one group, while the page is open', () => {
  const nameField = () => screen.findByPlaceholderText('e.g. Production Linux');

  it('opens that group', async () => {
    render(<DeviceGroupsPage />);
    await loaded();
    follow('#edit=g-laptops');
    expect(await nameField()).toHaveValue('Laptops');
  });

  it('in the question about a deletion: the group that the link names opens in its place, and nothing is deleted', async () => {
    usage = { groups: { count: 1, items: [{ id: 'g-laptops', name: 'Laptops' }] } };
    window.history.replaceState(null, '', '/devices/groups#sort=name');
    const entries = window.history.length;
    const user = userEvent.setup();
    render(<DeviceGroupsPage />);
    const heading = await loaded();
    await user.click(within(heading.closest('[data-testid^="device-group-"]') as HTMLElement).getByRole('button', { name: 'Delete' }));
    const link = await within(await screen.findByTestId('delete-group-usage')).findByRole('link', { name: 'Laptops' });
    expect(link).toHaveAttribute('href', '/devices/groups#edit=g-laptops');
    await user.click(link);
    expect(await nameField()).toHaveValue('Laptops');
    expect(screen.queryByTestId('delete-group-dialog')).toBeNull();
    // The order stays, and the dialog is no step for Back, as every dialog of this page.
    expect(window.location.hash).toBe('#sort=name&edit=g-laptops');
    expect(window.history.length).toBe(entries);
    expect(mockFetch.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);
  });

  it('does not take the text typed into another group, and the address names the open one', async () => {
    window.history.replaceState(null, '', '/devices/groups#edit=g-kiosks');
    const user = userEvent.setup();
    render(<DeviceGroupsPage />);
    const field = await nameField();
    await user.type(field, ' in the lobby');
    follow('#edit=g-laptops');
    expect(field).toHaveValue('Kiosks in the lobby');
    expect(window.location.hash).toBe('#edit=g-kiosks');
  });

  it('to a group that is not in the list says so', async () => {
    render(<DeviceGroupsPage />);
    await loaded();
    follow('#edit=g-gone');
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'warning', message: expect.stringContaining('not in this list'),
    })));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(window.location.hash).toBe('');
  });

  it('to a group that this person may not change finds it in the list', async () => {
    groups = [...groups, group({ id: 'g-all', name: 'Servers everywhere', ownerScope: 'partner', orgId: null })];
    useAuthStore.setState({ user: { id: 'u1', canManagePartnerWide: false, permissions: [{ resource: 'devices', action: 'read' }] } as never });
    window.history.replaceState(null, '', '/devices/groups#owner=organization');
    render(<DeviceGroupsPage />);
    await loaded();
    follow('#edit=g-all');
    await waitFor(() => expect(names()).toEqual(['Servers everywhere']));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(window.location.hash).toBe('#q=Servers%20everywhere');
  });
});

describe('a link to one group, and what else is going on', () => {
  const nameField = () => screen.findByPlaceholderText('e.g. Production Linux');

  it('does not take the text typed into a new group', async () => {
    const user = userEvent.setup();
    render(<DeviceGroupsPage />);
    await loaded();
    await user.click(screen.getByRole('button', { name: 'Create Group' }));
    const field = await nameField();
    await user.type(field, 'Lobby screens');
    follow('#edit=g-laptops');
    expect(field).toHaveValue('Lobby screens');
    expect(window.location.hash).toBe('#create');
  });

  it('waits for the groups after a failed first read, and opens once Try again has them', async () => {
    const answers = mockFetch.getMockImplementation()!;
    let broken = true;
    mockFetch.mockImplementation(async (url, init) => broken && String(url).startsWith('/device-groups?')
      ? json({ error: 'boom' }, 500) : answers(url, init));
    window.history.replaceState(null, '', '/devices/groups#edit=g-laptops');
    const user = userEvent.setup();
    render(<DeviceGroupsPage />);
    const again = await screen.findByRole('button', { name: 'Try again' });
    expect(window.location.hash).toBe('#edit=g-laptops');
    broken = false;
    await user.click(again);
    expect(await nameField()).toHaveValue('Laptops');
    expect(mockToast).not.toHaveBeenCalled();
  });

  it('is no link while the deletion runs, and is one again beside the reason of a refusal', async () => {
    usage = { groups: { count: 1, items: [{ id: 'g-laptops', name: 'Laptops' }] } };
    const answers = mockFetch.getMockImplementation()!;
    let answer: (response: Response) => void = () => {};
    mockFetch.mockImplementation(async (url, init) => init?.method === 'DELETE'
      ? new Promise<Response>((resolve) => { answer = resolve; }) : answers(url, init));
    const user = userEvent.setup();
    render(<DeviceGroupsPage />);
    const heading = await loaded();
    await user.click(within(heading.closest('[data-testid^="device-group-"]') as HTMLElement).getByRole('button', { name: 'Delete' }));
    const used = await screen.findByTestId('delete-group-usage');
    await user.click(screen.getByTestId('delete-group-confirm'));
    expect(within(used).queryByRole('link', { name: 'Laptops' })).toBeNull();
    expect(used).toHaveTextContent('Laptops');
    await act(async () => answer(json({ error: 'Still in use' }, 409)));
    expect(await within(screen.getByTestId('delete-group-dialog')).findByRole('alert')).toHaveTextContent('Still in use');
    expect(within(used).getByRole('link', { name: 'Laptops' })).toBeInTheDocument();
  });
});

describe('a person who may see groups and not change them', () => {
  beforeEach(() => {
    useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: 'devices', action: 'read' }] } as never });
  });

  it('is offered no change, and still "View devices"', async () => {
    render(<DeviceGroupsPage />);
    await loaded();
    for (const name of ['Create Group', 'Edit', 'Delete']) expect(screen.queryByRole('button', { name })).toBeNull();
    expect(screen.queryByTestId('group-actions-g-kiosks')).toBeNull();
    expect(screen.queryByText('Drag devices between groups')).toBeNull();
    expect(screen.getByTestId('group-view-devices-g-kiosks')).toBeInTheDocument();
  });

  it('finds the group of a link in the list, in place of a form that cannot be saved', async () => {
    render(<DeviceGroupsPage />);
    await loaded();
    follow('#edit=g-laptops');
    await waitFor(() => expect(names()).toEqual(['Laptops']));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(window.location.hash).toBe('#q=Laptops');
  });

  it('gets no form from the address of a new group', async () => {
    window.history.replaceState(null, '', '/devices/groups#create');
    render(<DeviceGroupsPage />);
    await loaded();
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('a group for all organizations', () => {
  const everywhere = group({ id: 'g-all', name: 'Servers everywhere', ownerScope: 'partner', orgId: null, deviceCount: 7 });

  it('offers no "View devices" while one organization is selected: the list would show its devices only', async () => {
    groups = [everywhere, KIOSKS];
    render(<DeviceGroupsPage />);
    await loaded('Servers everywhere');
    expect(screen.getByTestId('group-device-count-g-all')).toHaveTextContent('7 devices');
    expect(screen.queryByTestId('group-view-devices-g-all')).toBeNull();
    expect(screen.getByTestId('group-view-devices-g-kiosks')).toBeInTheDocument();
  });

  it('offers it while all organizations are shown', async () => {
    useOrgStore.setState({ currentOrgId: null, allOrgs: true });
    groups = [everywhere];
    render(<DeviceGroupsPage />);
    await loaded('Servers everywhere');
    expect(screen.getByTestId('group-view-devices-g-all')).toHaveAttribute('href', screen.getByTestId('group-device-count-g-all').getAttribute('href'));
  });
});
