import '@/lib/i18n';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceListQuery } from '@breeze/shared';
import { useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { encodeListFilter } from '@/components/shared/list/useListHashState';
import { json, serveDeviceList, summary, uuid } from './list/deviceListTestKit';
import { PartnerGroupMembers, PARTNER_GROUP_MEMBERS_LIST_ID, partnerGroupMembersHashPrefix } from './PartnerGroupDetails';

const previewState = vi.hoisted(() => ({ available: true, settled: true }));
vi.mock('@/components/devices/list/useDeviceListPreview', () => ({
  useDeviceListPreview: () => ({ available: previewState.available, settled: previewState.settled }),
}));

const listFetch = vi.hoisted(() => vi.fn());
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: listFetch,
}));
vi.mock('@/lib/listPreferences', () => ({
  saveListPreferences: vi.fn((_listId: string, prefs: unknown) => Promise.resolve(prefs)),
}));

const GROUP = uuid(901);
const OTHER_GROUP = uuid(902);
const ONLINE = { operator: 'AND' as const, conditions: [{ field: 'status', operator: 'equals' as const, value: 'online' }] };

const memberQueries = (queries: DeviceListQuery[]) => queries.filter((q) => q.scope.groupIds?.includes(GROUP));

beforeEach(() => {
  window.localStorage.clear();
  listFetch.mockReset();
  previewState.available = true;
  previewState.settled = true;
  window.history.replaceState(null, '', '/devices/groups');
  useAuthStore.setState({
    user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: [{ resource: '*', action: '*' }] },
  } as never);
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, organizationsLoaded: true, organizations: [] } as never);
});

async function expand(groupId = GROUP) {
  fireEvent.click(screen.getByTestId(`partner-group-members-toggle-${groupId}`));
}

describe('partner group members on the shared device list', () => {
  it('reads nothing until expanded, then lists the group members through scope.groupIds', async () => {
    const server = serveDeviceList(listFetch, () => ({
      rows: [summary(1, { hostname: 'branch-pc', orgName: 'Northwind' })],
      total: 1,
    }));
    render(<PartnerGroupMembers groupId={GROUP} />);
    await new Promise((r) => setTimeout(r, 20));
    expect(listFetch).not.toHaveBeenCalled();

    await expand();
    const list = await screen.findByTestId(`partner-group-members-${GROUP}`);
    expect((await within(list).findAllByText('branch-pc')).length).toBeGreaterThan(0);
    expect(server.queries[0]!.scope).toEqual({ groupIds: [GROUP] });
    expect(server.calls.map((c) => c.url).filter((u) => u.includes('/device-groups/'))).toEqual([]);
  });

  it('offers the row and bulk actions of the Devices page (#14905)', async () => {
    serveDeviceList(listFetch, () => ({ rows: [summary(1, { hostname: 'branch-pc', orgName: 'Northwind' })], total: 1 }));
    render(<PartnerGroupMembers groupId={GROUP} />);
    await expand();
    const testId = `partner-group-members-${GROUP}`;
    const list = await screen.findByTestId(testId);
    await within(list).findAllByText('branch-pc');
    fireEvent.click(screen.getByTestId(`${testId}-table-select-page`));
    expect(await screen.findByTestId(`${testId}-bulk`)).toBeInTheDocument();
    fireEvent.click(within(list).getAllByRole('button', { name: /Actions for branch-pc/ })[0]!);
    expect(await screen.findByRole('menuitem', { name: 'Reboot' })).toBeInTheDocument();
  });

  it('draws the old columns by default: device, organization and status', async () => {
    serveDeviceList(listFetch, () => ({ rows: [summary(1, { hostname: 'branch-pc', orgName: 'Northwind' })], total: 1 }));
    render(<PartnerGroupMembers groupId={GROUP} />);
    await expand();
    const list = await screen.findByTestId(`partner-group-members-${GROUP}`);
    await within(list).findAllByText('branch-pc');
    const testId = `partner-group-members-${GROUP}`;
    expect(screen.getByTestId(`${testId}-table-sort-hostname`)).toBeInTheDocument();
    expect(screen.getByTestId(`${testId}-table-sort-organization`)).toBeInTheDocument();
    expect(screen.getByTestId(`${testId}-table-sort-status`)).toBeInTheDocument();
    expect(within(list).getAllByText('Northwind').length).toBeGreaterThan(0);
    expect(screen.queryByTestId(`${testId}-table-sort-os`)).toBeNull();
  });

  it('keeps the members of this group when the link names another group', async () => {
    const prefix = partnerGroupMembersHashPrefix(GROUP);
    window.history.replaceState(null, '', `/devices/groups#${prefix}.group=${OTHER_GROUP}`);
    const server = serveDeviceList(listFetch, () => ({ rows: [summary(1)], total: 1 }));
    render(<PartnerGroupMembers groupId={GROUP} />);
    await expand();
    await screen.findAllByText('host-1');
    expect(server.queries.length).toBeGreaterThan(0);
    for (const query of server.queries) expect(query.scope).toEqual({ groupIds: [GROUP] });
  });

  it('an empty group says so, not "no match", when the link names another group', async () => {
    const prefix = partnerGroupMembersHashPrefix(GROUP);
    window.history.replaceState(null, '', `/devices/groups#${prefix}.group=${OTHER_GROUP}`);
    const server = serveDeviceList(listFetch, () => ({ rows: [], total: 0 }));
    render(<PartnerGroupMembers groupId={GROUP} />);
    await expand();
    expect(await screen.findByText('No devices in this group.')).toBeInTheDocument();
    expect(screen.queryByTestId(`partner-group-members-${GROUP}-state-clear-filters`)).toBeNull();
    expect(window.location.hash).not.toContain(`${prefix}.group=`);
    for (const query of server.queries) expect(query.scope).toEqual({ groupIds: [GROUP] });
  });

  it('shows a member by its display name, and reads every organization while the switcher names one', async () => {
    useOrgStore.setState({ currentOrgId: 'org-1', allOrgs: false } as never);
    const server = serveDeviceList(listFetch, () => ({
      rows: [summary(1, { hostname: 'pc-1', displayName: 'Front Desk' })],
      total: 1,
    }));
    render(<PartnerGroupMembers groupId={GROUP} />);
    await expand();
    const list = await screen.findByTestId(`partner-group-members-${GROUP}`);
    expect((await within(list).findAllByText('Front Desk')).length).toBeGreaterThan(0);
    for (const query of server.queries) expect(query.scope).toEqual({ groupIds: [GROUP] });
  });

  it('keeps the Organization column while the switcher names one organization: the members span organizations (#14316)', async () => {
    useOrgStore.setState({ currentOrgId: 'org-1', allOrgs: false } as never);
    serveDeviceList(listFetch, () => ({ rows: [summary(1, { hostname: 'branch-pc', orgName: 'Northwind' })], total: 1 }));
    render(<PartnerGroupMembers groupId={GROUP} />);
    await expand();
    const list = await screen.findByTestId(`partner-group-members-${GROUP}`);
    await within(list).findAllByText('branch-pc');
    const testId = `partner-group-members-${GROUP}`;
    expect(screen.getByTestId(`${testId}-table-sort-organization`)).toBeInTheDocument();
    expect(within(list).getAllByText('Northwind').length).toBeGreaterThan(0);
    fireEvent.click(screen.getByTestId(`${testId}-columns-trigger`));
    const option = screen.getByTestId(`${testId}-columns-option-organization`);
    expect(within(option).getByRole('checkbox')).toBeEnabled();
    expect(within(option).getByRole('checkbox')).toBeChecked();
    expect(option.textContent).not.toContain('Hidden because one organization is selected');
  });

  it('applies the filter in its own hash keys and writes no Devices page keys', async () => {
    const prefix = partnerGroupMembersHashPrefix(GROUP);
    window.history.replaceState(null, '', `/devices/groups#review=needs&${prefix}.filters=${encodeListFilter(ONLINE)}`);
    const server = serveDeviceList(listFetch, () => ({ rows: [summary(1)], total: 1 }));
    render(<PartnerGroupMembers groupId={GROUP} />);
    await expand();
    await screen.findAllByText('host-1');
    expect(memberQueries(server.queries)[0]!.filter).toEqual(ONLINE);
    expect(window.location.hash).toContain('review=needs');
    expect(window.location.hash).not.toContain('filtersV2');
    expect(window.location.hash).not.toContain('deviceClass');
  });

  it('gives two expanded groups on one page their own lists', async () => {
    const otherPrefix = partnerGroupMembersHashPrefix(OTHER_GROUP);
    window.history.replaceState(null, '', `/devices/groups#${otherPrefix}.filters=${encodeListFilter(ONLINE)}`);
    const server = serveDeviceList(listFetch, (q) => ({
      rows: [summary(q.scope.groupIds?.[0] === GROUP ? 1 : 2)],
      total: 1,
    }));
    render(
      <>
        <PartnerGroupMembers groupId={GROUP} />
        <PartnerGroupMembers groupId={OTHER_GROUP} />
      </>,
    );
    await expand(GROUP);
    await expand(OTHER_GROUP);
    await screen.findAllByText('host-1');
    await screen.findAllByText('host-2');
    const mine = memberQueries(server.queries);
    const theirs = server.queries.filter((q) => q.scope.groupIds?.includes(OTHER_GROUP));
    expect(mine.every((q) => q.filter === undefined)).toBe(true);
    expect(theirs.every((q) => JSON.stringify(q.filter) === JSON.stringify(ONLINE))).toBe(true);
    for (const q of server.queries) expect(q.scope.groupIds).toHaveLength(1);
  });

  it('keeps its settings under its own list id', async () => {
    serveDeviceList(listFetch, () => ({ rows: [summary(1)], total: 1 }));
    render(<PartnerGroupMembers groupId={GROUP} />);
    await expand();
    await screen.findAllByText('host-1');
    const testId = `partner-group-members-${GROUP}`;
    fireEvent.click(screen.getByTestId(`${testId}-columns-trigger`));
    fireEvent.click(within(screen.getByTestId(`${testId}-columns-option-os`)).getByRole('checkbox'));
    await waitFor(() =>
      expect(window.localStorage.getItem(`breeze.list.u1.${PARTNER_GROUP_MEMBERS_LIST_ID}`)).not.toBeNull(),
    );
  });

  it.each([
    ['one customer', { currentOrgId: 'org-1', allOrgs: false }, false],
    ['all customers', { currentOrgId: null, allOrgs: true }, true],
  ])('with %s in the switcher, Deploy software is offered: %s', async (_name, scope, offered) => {
    useOrgStore.setState(scope as never);
    serveDeviceList(listFetch, () => ({ rows: [summary(1)], total: 1 }));
    render(<PartnerGroupMembers groupId={GROUP} />);
    await expand();
    await screen.findAllByText('host-1');
    fireEvent.click(screen.getAllByRole('button', { name: /Actions for host-1/ })[0]!);
    expect(await screen.findByRole('menuitem', { name: 'Reboot' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: /Deploy software/ }) !== null).toBe(offered);
  });

  it('says the group has no devices when it has none', async () => {
    serveDeviceList(listFetch, () => ({ rows: [], total: 0 }));
    render(<PartnerGroupMembers groupId={GROUP} />);
    await expand();
    expect(await screen.findByText('No devices in this group.')).toBeInTheDocument();
  });

  it('shows the error with Retry, and reads again on Retry', async () => {
    let failing = true;
    const server = serveDeviceList(listFetch, () =>
      failing ? json({ error: 'Temporarily unavailable', code: 'LIST_QUERY_TIMEOUT' }, 503) : { rows: [summary(1)], total: 1 },
    );
    render(<PartnerGroupMembers groupId={GROUP} />);
    await expand();
    const retry = await screen.findByTestId(`partner-group-members-${GROUP}-state-retry`);
    failing = false;
    fireEvent.click(retry);
    await screen.findAllByText('host-1');
    expect(server.queries.length).toBeGreaterThan(1);
  });

  it('shows the permission state for a 403', async () => {
    serveDeviceList(listFetch, () => json({ error: 'Access denied', code: 'ACCESS_DENIED' }, 403));
    render(<PartnerGroupMembers groupId={GROUP} />);
    await expand();
    expect(await screen.findByTestId(`partner-group-members-${GROUP}-state-forbidden`)).toBeInTheDocument();
  });

  it('collapses again', async () => {
    serveDeviceList(listFetch, () => ({ rows: [summary(1)], total: 1 }));
    render(<PartnerGroupMembers groupId={GROUP} />);
    await expand();
    await screen.findAllByText('host-1');
    await expand();
    await waitFor(() => expect(screen.queryByTestId(`partner-group-members-${GROUP}`)).toBeNull());
  });

  it('reads nothing while the preview answer is unknown', async () => {
    previewState.settled = false;
    previewState.available = false;
    render(<PartnerGroupMembers groupId={GROUP} />);
    await expand();
    expect(screen.getByRole('status')).toHaveTextContent('Loading members…');
    await new Promise((r) => setTimeout(r, 20));
    expect(listFetch).not.toHaveBeenCalled();
  });

  it('keeps the old members table while the preview is off', async () => {
    previewState.available = false;
    listFetch.mockResolvedValue(
      json({ data: [{ deviceId: 'd1', orgId: 'o1', hostname: 'old-pc', displayName: null, status: 'online' }] }),
    );
    render(<PartnerGroupMembers groupId={GROUP} />);
    await expand();
    expect(await screen.findByText('old-pc')).toBeInTheDocument();
    expect(listFetch).toHaveBeenCalledWith(`/device-groups/${GROUP}/devices`);
    expect(listFetch.mock.calls.filter(([u]) => u === '/devices/query')).toEqual([]);
  });
});
