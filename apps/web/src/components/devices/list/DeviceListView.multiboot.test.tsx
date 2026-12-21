/**
 * The Devices list draws the boot profiles of a multi-boot machine together,
 * within the page shown (#14464), as the earlier list did (#2138): the active
 * profile leads, its expected offline profiles are folded into lines under it
 * while "Collapse linked inactive profiles" is on, and an all-offline group is
 * marked with the group's left edge.
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceSummary, FilterConditionGroup } from '@breeze/shared';

import '../../../lib/i18n';
import { readLinkedProfileCollapsePreference, writeLinkedProfileCollapsePreference } from '../../../lib/appearance';
import { fetchWithAuth, useAuthStore } from '../../../stores/auth';
import { useOrgStore } from '../../../stores/orgStore';
import { formatDeviceOsVersion } from '../osDisplay';
import { ActionMenu } from '../../shared/ActionMenu';
import { DeviceListView, type DeviceListViewProps } from './DeviceListView';
import { useCollapseLinkedProfilesItem } from './collapseLinkedProfilesItem';
import { json, serveDeviceList, summary, uuid } from './deviceListTestKit';

vi.mock('../../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('../../../lib/listPreferences', () => ({
  saveListPreferences: vi.fn((_listId: string, prefs: unknown) => Promise.resolve(prefs)),
}));
vi.mock('../../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../deviceAttentionCounts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../deviceAttentionCounts')>()),
  useDeviceAttentionCounts: vi.fn(() => () => ({ state: 'loading' })),
}));
vi.mock('../../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: () => true }),
}));
vi.mock('../DeviceFilterToolbar', () => ({
  DeviceFilterToolbar: ({ value }: { value: FilterConditionGroup | null }) => (
    <div data-testid="toolbar-stub" data-filter={JSON.stringify(value)} />
  ),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const LIST = 'devices-list-v2';
const MB = 'multiboot-group-1';
const MB2 = 'multiboot-group-2';
const VM = 'vm-group-1';
const EDGE = 'border-l-primary/40';

/** The Devices page's list: multi-boot groups on (the default is off). */
function renderView(overrides: Partial<DeviceListViewProps> = {}) {
  const props: DeviceListViewProps = {
    context: { scope: 'all' },
    handlers: { reboot: vi.fn() },
    messagingEnabled: false,
    multibootGroups: true,
    ...overrides,
  };
  return render(<DeviceListView {...props} />);
}

const plain = (n: number) => summary(n, { hostname: `pc-${n}` });
/** A boot profile of the multi-boot machine `group`. */
const profile = (n: number, status: string, over: Partial<DeviceSummary> = {}) =>
  summary(n, { hostname: `mb-${n}`, linkGroupId: MB, status, ...over });
const host = (n: number) => summary(n, { hostname: `hv-${n}`, linkGroupId: VM, linkGroupRole: 'host' });
const guest = (n: number) => summary(n, { hostname: `vm-${n}`, linkGroupId: VM, linkGroupRole: 'guest' });

const table = () => screen.getByTestId(`${LIST}-table`);
const rowOf = (n: number) => screen.getByTestId(`${LIST}-table-row-agent:${uuid(n)}`);
const queryRow = (n: number) => screen.queryByTestId(`${LIST}-table-row-agent:${uuid(n)}`);
const tickOf = (n: number) => screen.getByTestId(`${LIST}-table-select-agent:${uuid(n)}`);
const lineOf = (n: number) => within(table()).getByTestId(`${LIST}-table-after-agent:${uuid(n)}`);
const toggleOf = (n: number) => within(table()).getByTestId(`${LIST}-multiboot-toggle-${uuid(n)}`);
const bulkCount = () => screen.getByTestId(`${LIST}-bulk-count`);
/** Hostnames of the drawn device rows, top to bottom (the name, not the lead's mark). */
const drawn = () =>
  Array.from(table().querySelectorAll('tbody tr[data-row-index]')).map((tr) => {
    const cell = tr.querySelector('[data-name-cell]')!.cloneNode(true) as HTMLElement;
    cell.querySelector('[data-row-lead]')?.remove();
    return cell.textContent!.match(/(?:hv|vm|pc|mb)-\d+/)![0];
  });

/** `GET /devices/link-groups/:groupId` for these groups (#14316): their members' statuses, by device number. */
const linkGroups = (groups: Record<string, Array<[number, string]>>) => (url: string) => {
  const id = /^\/devices\/link-groups\/([^/?]+)$/.exec(url)?.[1];
  const members = id ? groups[decodeURIComponent(id)] : undefined;
  return members
    ? json({ id, kind: 'multiboot', members: members.map(([n, status]) => ({ deviceId: uuid(n), hostname: `mb-${n}`, displayName: null, status, role: null })) })
    : undefined;
};

async function show(rows: DeviceSummary[], total = rows.length, other?: Parameters<typeof serveDeviceList>[2]) {
  serveDeviceList(fetchMock, () => ({ rows, total }), other);
  renderView();
  await screen.findByTestId(`${LIST}-table`);
  await within(table()).findAllByRole('row');
}

beforeEach(() => {
  fetchMock.mockReset();
  window.history.replaceState(null, '', '/devices');
  window.localStorage.clear();
  writeLinkedProfileCollapsePreference('on');
  useAuthStore.setState({
    user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: [{ resource: '*', action: '*' }] },
  } as never);
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, error: null, organizationsLoaded: true, organizations: [] } as never);
});

describe('DeviceListView: multi-boot link groups (#14464)', () => {
  it('folds the expected offline profiles into lines under the active profile, which keeps its sorted place', async () => {
    const lastSeenAt = new Date(Date.now() - 3 * 3600_000).toISOString();
    await show([
      profile(6, 'offline', { os: 'linux', osVersion: 'Ubuntu 24.04', agentVersion: '1.2.3', lastSeenAt }),
      plain(1),
      profile(3, 'online'),
      plain(4),
      profile(7, 'offline', { os: 'macos', osVersion: '15.1' }),
    ]);
    expect(drawn()).toEqual(['pc-1', 'mb-3', 'pc-4']);
    expect(queryRow(6)).toBeNull();
    expect(queryRow(7)).toBeNull();

    const line = lineOf(3);
    expect(line.className).toContain(EDGE);
    expect(rowOf(3).className).toContain(EDGE);
    for (const n of [1, 4]) expect(rowOf(n).className).not.toContain(EDGE);
    const folded6 = within(line).getByTestId(`${LIST}-multiboot-folded-${uuid(6)}`);
    expect(folded6).toHaveTextContent(formatDeviceOsVersion('linux', 'Ubuntu 24.04'));
    expect(folded6).toHaveTextContent('· inactive');
    expect(folded6).toHaveTextContent('Expected offline');
    expect(folded6).toHaveTextContent('Last seen');
    expect(folded6).toHaveTextContent('Agent v1.2.3');
    expect(within(line).getByTestId(`${LIST}-multiboot-folded-${uuid(7)}`)).toHaveTextContent('Expected offline');
    // The line is the expand control, reachable with Tab.
    const expand = within(line).getByTestId(`${LIST}-multiboot-expand-${uuid(3)}`);
    expect(expand.tagName).toBe('BUTTON');
    expect(expand).toHaveAttribute('aria-expanded', 'false');
    expect(expand).not.toHaveAttribute('tabindex', '-1');

    const toggle = toggleOf(3);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(toggle).toHaveAccessibleName('Show the 2 expected offline profiles of mb-3');
  });

  it('expanding draws the folded profiles as rows under the active profile; the toggle folds them again', async () => {
    await show([profile(6, 'offline'), plain(1), profile(3, 'online'), plain(4)]);
    fireEvent.click(within(lineOf(3)).getByTestId(`${LIST}-multiboot-expand-${uuid(3)}`));
    expect(drawn()).toEqual(['pc-1', 'mb-3', 'mb-6', 'pc-4']);
    expect(screen.queryByTestId(`${LIST}-table-after-agent:${uuid(3)}`)).toBeNull();
    // The line is gone: the keyboard lands on the active profile's toggle.
    await waitFor(() => expect(toggleOf(3)).toHaveFocus());
    expect(toggleOf(3)).toHaveAttribute('aria-expanded', 'true');
    expect(toggleOf(3)).toHaveAccessibleName('Fold the expected offline profile of mb-3');
    for (const n of [3, 6]) expect(rowOf(n).className).toContain(EDGE);
    expect(within(rowOf(6)).getByTestId(`${LIST}-multiboot-member-${uuid(6)}`)).toHaveTextContent(
      'Linked boot profile of mb-3',
    );

    fireEvent.click(toggleOf(3));
    expect(drawn()).toEqual(['pc-1', 'mb-3', 'pc-4']);
    expect(lineOf(3)).toBeInTheDocument();
  });

  it('nothing is folded or marked while "Collapse linked inactive profiles" is off', async () => {
    writeLinkedProfileCollapsePreference('off');
    await show([profile(1, 'online'), plain(4), profile(6, 'offline')]);
    expect(drawn()).toEqual(['mb-1', 'pc-4', 'mb-6']);
    expect(table().querySelectorAll('tbody tr')).toHaveLength(3);
    for (const n of [1, 6]) expect(rowOf(n).className).not.toContain(EDGE);
    expect(screen.queryByTestId(`${LIST}-multiboot-toggle-${uuid(1)}`)).toBeNull();
  });

  it('a list that turns multi-boot groups off draws every profile as a plain row', async () => {
    serveDeviceList(fetchMock, () => ({ rows: [profile(1, 'online'), plain(4), profile(6, 'offline')], total: 3 }));
    renderView({ multibootGroups: false });
    await screen.findByTestId(`${LIST}-table`);
    await within(table()).findAllByRole('row');
    expect(drawn()).toEqual(['mb-1', 'pc-4', 'mb-6']);
    for (const n of [1, 6]) expect(rowOf(n).className).not.toContain(EDGE);
  });

  it('a mount that does not ask for multi-boot groups draws every profile as a plain row', async () => {
    serveDeviceList(fetchMock, () => ({
      rows: [profile(1, 'online'), plain(4), profile(6, 'offline'), summary(8, { hostname: 'mb-8', linkGroupId: MB2, status: 'offline' }), plain(5), summary(9, { hostname: 'mb-9', linkGroupId: MB2, status: 'offline' })],
      total: 6,
    }));
    render(<DeviceListView context={{ scope: 'all' }} handlers={{ reboot: vi.fn() }} messagingEnabled={false} />);
    await screen.findByTestId(`${LIST}-table`);
    await within(table()).findAllByRole('row');
    expect(drawn()).toEqual(['mb-1', 'pc-4', 'mb-6', 'mb-8', 'pc-5', 'mb-9']);
    for (const n of [1, 6, 8, 9]) expect(rowOf(n).className).not.toContain(EDGE);
    expect(screen.queryByTestId(`${LIST}-multiboot-toggle-${uuid(1)}`)).toBeNull();
    expect(screen.queryByTestId(`${LIST}-multiboot-offline-${uuid(8)}`)).toBeNull();
  });

  it('turning multi-boot groups off leaves VM host nesting as it is', async () => {
    serveDeviceList(fetchMock, () => ({ rows: [guest(2), plain(4), host(3)], total: 3 }));
    renderView({ multibootGroups: false });
    await screen.findByTestId(`${LIST}-table`);
    await within(table()).findAllByRole('row');
    expect(drawn()).toEqual(['pc-4', 'hv-3', 'vm-2']);
    expect(within(table()).getByTestId(`${LIST}-vm-toggle-${uuid(3)}`)).toHaveAttribute('aria-expanded', 'true');
  });

  it('follows the setting while the list is open', async () => {
    await show([profile(1, 'online'), plain(4), profile(6, 'offline')]);
    expect(drawn()).toEqual(['mb-1', 'pc-4']);
    act(() => writeLinkedProfileCollapsePreference('off'));
    expect(drawn()).toEqual(['mb-1', 'pc-4', 'mb-6']);
    act(() => writeLinkedProfileCollapsePreference('on'));
    expect(drawn()).toEqual(['mb-1', 'pc-4']);
  });

  it('folding keeps a ticked profile selected and the bar says it is out of view; "select page" covers folded profiles, shift ranges skip them (#14316)', async () => {
    await show([profile(3, 'online'), profile(6, 'offline'), plain(4), plain(5)]);
    fireEvent.click(within(lineOf(3)).getByTestId(`${LIST}-multiboot-expand-${uuid(3)}`));
    fireEvent.click(tickOf(6));
    fireEvent.click(tickOf(4));
    expect(bulkCount()).toHaveTextContent('2 selected');

    fireEvent.click(toggleOf(3));
    expect(drawn()).toEqual(['mb-3', 'pc-4', 'pc-5']);
    expect(bulkCount()).toHaveTextContent('2 selected');
    expect(screen.getByTestId(`${LIST}-bulk-note`)).toHaveTextContent('Includes 1 device folded out of view on this page');

    fireEvent.click(screen.getByTestId(`${LIST}-table-select-page`));
    expect(bulkCount()).toHaveTextContent('4 selected');
    fireEvent.click(screen.getByTestId(`${LIST}-table-select-page`));
    expect(screen.queryByTestId(`${LIST}-bulk`)).toBeNull();
    fireEvent.click(tickOf(3));
    fireEvent.click(tickOf(5), { shiftKey: true });
    expect(bulkCount()).toHaveTextContent('3 selected');
    expect(screen.queryByTestId(`${LIST}-bulk-note`)).toBeNull();

    fireEvent.click(toggleOf(3));
    expect(tickOf(6)).not.toBeChecked();
  });

  it('"select page" ticks the folded profiles as it ticks them unfolded (#14316)', async () => {
    await show([profile(3, 'online'), profile(6, 'offline'), plain(4)]);
    fireEvent.click(screen.getByTestId(`${LIST}-table-select-page`));
    expect(bulkCount()).toHaveTextContent('3 selected');
    fireEvent.click(toggleOf(3));
    expect(tickOf(6)).toBeChecked();
    expect(screen.queryByTestId(`${LIST}-bulk-note`)).toBeNull();
  });

  it('arrow keys skip the folded profiles', async () => {
    await show([profile(3, 'online'), profile(6, 'offline'), plain(4)]);
    const link = (n: number) => within(rowOf(n).querySelector('[data-name-cell]') as HTMLElement).getByRole('link');
    act(() => link(3).focus());
    fireEvent.keyDown(link(3), { key: 'ArrowDown' });
    expect(link(4)).toHaveFocus();
  });

  it('draws an all-offline group together at its first profile, with the group edge and its mark', async () => {
    await show([plain(1), profile(2, 'offline'), plain(4), profile(6, 'offline'), plain(5)], 5, linkGroups({ [MB]: [[2, 'offline'], [6, 'offline']] }));
    await waitFor(() => expect(drawn()).toEqual(['pc-1', 'mb-2', 'mb-6', 'pc-4', 'pc-5']));
    for (const n of [2, 6]) {
      expect(rowOf(n).className).toContain(EDGE);
      const mark = within(rowOf(n)).getByTestId(`${LIST}-multiboot-offline-${uuid(n)}`);
      expect(mark).toHaveAttribute(
        'title',
        'Linked multi-boot profile — all boot profiles of this machine are offline.',
      );
    }
    for (const n of [1, 4, 5]) expect(rowOf(n).className).not.toContain(EDGE);
    expect(screen.queryByTestId(`${LIST}-multiboot-toggle-${uuid(2)}`)).toBeNull();
  });

  it('an all-offline group stays plain rows in place while the setting is off', async () => {
    writeLinkedProfileCollapsePreference('off');
    await show([plain(1), profile(2, 'offline'), plain(4), profile(6, 'offline')]);
    expect(drawn()).toEqual(['pc-1', 'mb-2', 'pc-4', 'mb-6']);
    for (const n of [2, 6]) expect(rowOf(n).className).not.toContain(EDGE);
    expect(screen.queryByTestId(`${LIST}-multiboot-offline-${uuid(2)}`)).toBeNull();
  });

  it('two profiles online at once stay plain rows, as in the earlier list', async () => {
    await show([profile(1, 'online'), plain(4), profile(6, 'online')]);
    expect(drawn()).toEqual(['mb-1', 'pc-4', 'mb-6']);
    for (const n of [1, 6]) expect(rowOf(n).className).not.toContain(EDGE);
  });

  it('a profile whose siblings are on another page is drawn as a plain row', async () => {
    await show([profile(1, 'online'), plain(4)], 60);
    expect(drawn()).toEqual(['mb-1', 'pc-4']);
    expect(rowOf(1).className).not.toContain(EDGE);
    expect(screen.queryByTestId(`${LIST}-table-after-agent:${uuid(1)}`)).toBeNull();
    expect(screen.queryByTestId(`${LIST}-multiboot-toggle-${uuid(1)}`)).toBeNull();
  });

  it('draws a VM host group and a multi-boot group on the same page', async () => {
    await show([
      guest(2),
      profile(6, 'offline'),
      host(3),
      plain(4),
      profile(7, 'online'),
      summary(8, { hostname: 'mb-8', linkGroupId: MB2, status: 'offline' }),
      summary(9, { hostname: 'mb-9', linkGroupId: MB2, status: 'offline' }),
    ], 7, linkGroups({ [MB2]: [[8, 'offline'], [9, 'offline']] }));
    await waitFor(() => expect(drawn()).toEqual(['hv-3', 'vm-2', 'pc-4', 'mb-7', 'mb-8', 'mb-9']));
    expect(within(table()).getByTestId(`${LIST}-vm-toggle-${uuid(3)}`)).toHaveAttribute('aria-expanded', 'true');
    expect(within(lineOf(7)).getByTestId(`${LIST}-multiboot-folded-${uuid(6)}`)).toBeInTheDocument();
    for (const n of [3, 2, 7, 8, 9]) expect(rowOf(n).className).toContain(EDGE);
    expect(rowOf(4).className).not.toContain(EDGE);
  });

  it('the phone cards draw the same order and the same folded line', async () => {
    await show([profile(6, 'offline'), plain(1), profile(3, 'online'), plain(4)]);
    const cards = screen.getByTestId(`${LIST}-cards`);
    expect(
      Array.from(cards.querySelectorAll('li[data-testid*="-card-agent:"]')).map((li) =>
        li.getAttribute('data-testid')!.replace(`${LIST}-cards-card-agent:`, ''),
      ),
    ).toEqual([1, 3, 4].map(uuid));
    const line = within(cards).getByTestId(`${LIST}-cards-after-agent:${uuid(3)}`);
    expect(within(line).getByTestId(`${LIST}-multiboot-folded-${uuid(6)}`)).toHaveTextContent('Expected offline');
    fireEvent.click(within(line).getByTestId(`${LIST}-multiboot-expand-${uuid(3)}`));
    expect(within(cards).getByTestId(`${LIST}-cards-card-agent:${uuid(6)}`)).toBeInTheDocument();
  });

  it('the grid view draws the profiles one after another with a caption, folding none', async () => {
    serveDeviceList(fetchMock, () => ({
      rows: [profile(6, 'offline'), plain(1), profile(3, 'online'), plain(4)],
      total: 4,
    }));
    renderView({ gridCard: (row) => <div key={row.rowId} data-testid={`card-${row.hostname}`}>{row.hostname}</div> });
    const grid = await screen.findByTestId(`${LIST}-grid`);
    await within(grid).findByTestId('card-mb-3');
    expect(Array.from(grid.querySelectorAll('[data-testid^="card-"]')).map((el) => el.textContent)).toEqual([
      'pc-1',
      'mb-3',
      'mb-6',
      'pc-4',
    ]);
    expect(within(grid).getByTestId(`${LIST}-grid-multiboot-member-${uuid(6)}`)).toHaveTextContent(
      'Linked boot profile of mb-3',
    );
  });
  it('the menu\'s "Collapse linked inactive profiles" re-arranges the open list at once and is stored', async () => {
    function PageWithMenu() {
      const item = useCollapseLinkedProfilesItem('page-collapse-linked');
      return (
        <>
          <ActionMenu label="More actions" testId="page-more" items={[item]} />
          <DeviceListView context={{ scope: 'all' }} handlers={{ reboot: vi.fn() }} messagingEnabled={false} multibootGroups />
        </>
      );
    }
    serveDeviceList(fetchMock, () => ({ rows: [profile(1, 'online'), plain(4), profile(6, 'offline')], total: 3 }));
    render(<PageWithMenu />);
    await screen.findByTestId(`${LIST}-table`);
    await within(table()).findAllByRole('row');
    expect(drawn()).toEqual(['mb-1', 'pc-4']);

    fireEvent.click(screen.getByTestId('page-more'));
    const item = await screen.findByTestId('page-collapse-linked');
    expect(item).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(item);
    expect(drawn()).toEqual(['mb-1', 'pc-4', 'mb-6']);
    expect(readLinkedProfileCollapsePreference()).toBe('off');

    fireEvent.click(screen.getByTestId('page-more'));
    const again = await screen.findByTestId('page-collapse-linked');
    expect(again).toHaveAttribute('aria-checked', 'false');
    fireEvent.click(again);
    expect(drawn()).toEqual(['mb-1', 'pc-4']);
    expect(readLinkedProfileCollapsePreference()).toBe('on');
  });
});
