/**
 * The Devices list nests the guest VMs of a VM host under their host, within
 * the page shown (#14460), as the earlier list did (#2308).
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceSummary, FilterConditionGroup } from '@breeze/shared';

import '../../../lib/i18n';
import { fetchWithAuth, useAuthStore } from '../../../stores/auth';
import { useOrgStore } from '../../../stores/orgStore';
import { DeviceListView, type DeviceListViewProps } from './DeviceListView';
import { serveDeviceList, summary, uuid } from './deviceListTestKit';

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
const VM = 'vm-group-1';

function renderView(overrides: Partial<DeviceListViewProps> = {}) {
  const props: DeviceListViewProps = {
    context: { scope: 'all' },
    handlers: { reboot: vi.fn() },
    messagingEnabled: false,
    ...overrides,
  };
  return render(<DeviceListView {...props} />);
}

const host = (n: number, over: Partial<DeviceSummary> = {}) =>
  summary(n, { hostname: `hv-${n}`, linkGroupId: VM, linkGroupRole: 'host', ...over });
const guest = (n: number, over: Partial<DeviceSummary> = {}) =>
  summary(n, { hostname: `vm-${n}`, linkGroupId: VM, linkGroupRole: 'guest', ...over });

const table = () => screen.getByTestId(`${LIST}-table`);
const rowOf = (n: number) => screen.getByTestId(`${LIST}-table-row-agent:${uuid(n)}`);
const tickOf = (n: number) => screen.getByTestId(`${LIST}-table-select-agent:${uuid(n)}`);
/** Hostnames of the drawn device rows, top to bottom (the name, not the lead's "Guest VM of …"). */
const drawn = () =>
  Array.from(table().querySelectorAll('tbody tr[data-row-index]')).map((tr) => {
    const cell = tr.querySelector('[data-name-cell]')!.cloneNode(true) as HTMLElement;
    cell.querySelector('[data-row-lead]')?.remove();
    return cell.textContent!.match(/(?:hv|vm|pc)-\d+/)![0];
  });

async function show(rows: DeviceSummary[]) {
  serveDeviceList(fetchMock, () => ({ rows, total: rows.length }));
  renderView();
  await screen.findByTestId(`${LIST}-table`);
  await within(table()).findAllByRole('row');
}

beforeEach(() => {
  fetchMock.mockReset();
  window.history.replaceState(null, '', '/devices');
  window.localStorage.clear();
  useAuthStore.setState({
    user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: [{ resource: '*', action: '*' }] },
  } as never);
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, error: null, organizationsLoaded: true, organizations: [] } as never);
});

describe('DeviceListView: VM host nesting (#14460)', () => {
  it('draws the guests directly under their host, which keeps its sorted place', async () => {
    await show([summary(1, { hostname: 'pc-1' }), guest(2), host(3), summary(4, { hostname: 'pc-4' }), guest(5)]);
    expect(drawn()).toEqual(['pc-1', 'hv-3', 'vm-2', 'vm-5', 'pc-4']);
    const toggle = within(rowOf(3)).getByTestId(`${LIST}-vm-toggle-${uuid(3)}`);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(toggle).toHaveAccessibleName('Hide the 2 guest VMs of hv-3');
    expect(toggle).toHaveTextContent('2');
    expect(within(rowOf(2)).getByTestId(`${LIST}-vm-guest-${uuid(2)}`)).toHaveTextContent('Guest VM of hv-3');
    for (const n of [3, 2, 5]) expect(rowOf(n).className).toContain('border-l-primary/40');
    for (const n of [1, 4]) expect(rowOf(n).className).not.toContain('border-l-primary/40');
    // The phone cards follow the same order, with the same marks.
    const cards = screen.getByTestId(`${LIST}-cards`);
    expect(
      Array.from(cards.querySelectorAll('li[data-testid*="-card-agent:"]')).map((li) =>
        li.getAttribute('data-testid')!.replace(`${LIST}-cards-card-agent:`, ''),
      ),
    ).toEqual([1, 3, 2, 5, 4].map(uuid));
    expect(within(cards).getByTestId(`${LIST}-vm-guest-${uuid(2)}`)).toHaveTextContent('Guest VM of hv-3');
  });

  it('a guest whose host is not on the page is drawn as a plain row in its place', async () => {
    await show([guest(2), summary(1, { hostname: 'pc-1' }), guest(5)]);
    expect(drawn()).toEqual(['vm-2', 'pc-1', 'vm-5']);
    expect(screen.queryByTestId(`${LIST}-vm-guest-${uuid(2)}`)).toBeNull();
    expect(rowOf(2).className).not.toContain('border-l-primary/40');
  });

  it('collapsing a host hides its guests behind one line, keeps them ticked, and "select page" covers them (#14316)', async () => {
    await show([host(3), guest(2), guest(5), summary(4, { hostname: 'pc-4' })]);
    fireEvent.click(tickOf(2));
    fireEvent.click(tickOf(4));
    expect(screen.getByTestId(`${LIST}-bulk-count`)).toHaveTextContent('2 selected');

    const toggle = within(table()).getByTestId(`${LIST}-vm-toggle-${uuid(3)}`);
    fireEvent.click(toggle);
    expect(drawn()).toEqual(['hv-3', 'pc-4']);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(toggle).toHaveAccessibleName('Show the 2 guest VMs of hv-3');
    const line = within(table()).getByTestId(`${LIST}-table-after-agent:${uuid(3)}`);
    const expand = within(line).getByRole('button', { name: '2 guest VMs hidden — click to expand' });
    // The line is a control of its own, reachable with Tab.
    expect(expand).not.toHaveAttribute('tabindex', '-1');
    // The ticked guest stays selected, out of view, and the bar says so.
    expect(screen.getByTestId(`${LIST}-bulk-count`)).toHaveTextContent('2 selected');
    expect(screen.getByTestId(`${LIST}-bulk-note`)).toHaveTextContent('Includes 1 device folded out of view on this page');

    fireEvent.click(screen.getByTestId(`${LIST}-table-select-page`));
    expect(screen.getByTestId(`${LIST}-bulk-count`)).toHaveTextContent('4 selected');
    expect(screen.getByTestId(`${LIST}-bulk-note`)).toHaveTextContent('Includes 2 devices folded out of view on this page');
    expect(tickOf(3)).toBeChecked();
    expect(tickOf(4)).toBeChecked();

    fireEvent.click(expand);
    expect(drawn()).toEqual(['hv-3', 'vm-2', 'vm-5', 'pc-4']);
    // The line is gone: the keyboard lands on the host's toggle, not the page.
    await waitFor(() => expect(within(table()).getByTestId(`${LIST}-vm-toggle-${uuid(3)}`)).toHaveFocus());
    expect(screen.queryByTestId(`${LIST}-table-after-agent:${uuid(3)}`)).toBeNull();
    expect(within(table()).getByTestId(`${LIST}-vm-toggle-${uuid(3)}`)).toHaveAttribute('aria-expanded', 'true');
    // Expanding shows the guests ticked, as "select page" left them.
    expect(tickOf(2)).toBeChecked();
    expect(tickOf(5)).toBeChecked();
    expect(screen.getByTestId(`${LIST}-bulk-count`)).toHaveTextContent('4 selected');
    expect(screen.queryByTestId(`${LIST}-bulk-note`)).toBeNull();
  });

  it('arrow keys move between the names of host and guests, never onto the toggle', async () => {
    await show([summary(1, { hostname: 'pc-1' }), host(3), guest(2)]);
    const link = (n: number) => within(rowOf(n).querySelector('[data-name-cell]') as HTMLElement).getByRole('link');
    act(() => link(1).focus());
    fireEvent.keyDown(link(1), { key: 'ArrowDown' });
    expect(link(3)).toHaveFocus();
    fireEvent.keyDown(link(3), { key: 'ArrowDown' });
    expect(link(2)).toHaveFocus();
    // The toggle is still in the active row's tab order.
    fireEvent.keyDown(link(2), { key: 'ArrowUp' });
    expect(within(table()).getByTestId(`${LIST}-vm-toggle-${uuid(3)}`)).toHaveAttribute('tabindex', '0');
  });

  it('a shift-click range never ticks a hidden guest', async () => {
    await show([host(3), guest(2), guest(5), summary(4, { hostname: 'pc-4' })]);
    fireEvent.click(within(table()).getByTestId(`${LIST}-vm-toggle-${uuid(3)}`));
    fireEvent.click(tickOf(3));
    fireEvent.click(tickOf(4), { shiftKey: true });
    expect(screen.getByTestId(`${LIST}-bulk-count`)).toHaveTextContent('2 selected');
    fireEvent.click(within(table()).getByTestId(`${LIST}-vm-toggle-${uuid(3)}`));
    expect(tickOf(2)).not.toBeChecked();
    expect(tickOf(5)).not.toBeChecked();
  });

  it('a shift-click after the anchor guest was hidden ticks only the row clicked', async () => {
    await show([host(3), guest(2), guest(5), summary(4, { hostname: 'pc-4' }), summary(6, { hostname: 'pc-6' })]);
    fireEvent.click(tickOf(5)); // anchor: vm-5
    fireEvent.click(within(table()).getByTestId(`${LIST}-vm-toggle-${uuid(3)}`));
    fireEvent.click(tickOf(6), { shiftKey: true });
    // vm-5 stays ticked out of view (#14316); the range does not run from it.
    expect(screen.getByTestId(`${LIST}-bulk-count`)).toHaveTextContent('2 selected');
    expect(tickOf(4)).not.toBeChecked();
  });

  it('the host toggle also expands again', async () => {
    await show([host(3), guest(2)]);
    const toggle = within(table()).getByTestId(`${LIST}-vm-toggle-${uuid(3)}`);
    fireEvent.click(toggle);
    expect(toggle).toHaveAccessibleName('Show the guest VM of hv-3');
    expect(
      within(within(table()).getByTestId(`${LIST}-table-after-agent:${uuid(3)}`)).getByRole('button', {
        name: '1 guest VM hidden — click to expand',
      }),
    ).toBeInTheDocument();
    fireEvent.click(toggle);
    expect(drawn()).toEqual(['hv-3', 'vm-2']);
  });

  it('the grid view orders guests under their host and marks them', async () => {
    serveDeviceList(fetchMock, () => ({ rows: [guest(2), summary(1, { hostname: 'pc-1' }), host(3)], total: 3 }));
    renderView({ gridCard: (row) => <div key={row.rowId} data-testid={`card-${row.hostname}`}>{row.hostname}</div> });
    const grid = await screen.findByTestId(`${LIST}-grid`);
    await within(grid).findByTestId('card-hv-3');
    expect(Array.from(grid.querySelectorAll('[data-testid^="card-"]')).map((el) => el.textContent)).toEqual([
      'pc-1',
      'hv-3',
      'vm-2',
    ]);
    expect(within(grid).getByTestId(`${LIST}-grid-vm-guest-${uuid(2)}`)).toHaveTextContent('Guest VM of hv-3');
  });

  it('the grid view collapses guests under their host, with the state the table uses', async () => {
    serveDeviceList(fetchMock, () => ({ rows: [guest(2), summary(1, { hostname: 'pc-1' }), host(3), guest(5)], total: 4 }));
    const openCard = vi.fn();
    const gridCard = (row: { rowId: string; hostname: string }) => (
      <div key={row.rowId} data-testid={`card-${row.hostname}`} onClick={() => openCard(row.hostname)}>
        {row.hostname}
      </div>
    );
    const props: DeviceListViewProps = {
      context: { scope: 'all' },
      handlers: { reboot: vi.fn() },
      messagingEnabled: false,
    };
    const { rerender } = render(<DeviceListView {...props} gridCard={gridCard} />);
    const grid = await screen.findByTestId(`${LIST}-grid`);
    await within(grid).findByTestId('card-hv-3');
    const cards = () =>
      Array.from(screen.getByTestId(`${LIST}-grid`).querySelectorAll('[data-testid^="card-"]')).map((el) => el.textContent);

    const toggle = within(grid).getByRole('button', { name: 'Hide the 2 guest VMs of hv-3' });
    expect(toggle.tagName).toBe('BUTTON');
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(toggle);
    expect(openCard).not.toHaveBeenCalled();
    expect(cards()).toEqual(['pc-1', 'hv-3']);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(toggle).toHaveAccessibleName('Show the 2 guest VMs of hv-3');
    expect(within(grid).getByRole('button', { name: '2 guest VMs hidden — click to expand' })).toBeInTheDocument();

    // Switching to the table keeps the host collapsed.
    rerender(<DeviceListView {...props} />);
    await screen.findByTestId(`${LIST}-table`);
    expect(drawn()).toEqual(['pc-1', 'hv-3']);
    // Expanded in the table, it is expanded back in the grid.
    fireEvent.click(within(table()).getByTestId(`${LIST}-vm-toggle-${uuid(3)}`));
    rerender(<DeviceListView {...props} gridCard={gridCard} />);
    await screen.findByTestId(`${LIST}-grid`);
    expect(cards()).toEqual(['pc-1', 'hv-3', 'vm-2', 'vm-5']);

    // The "hidden" line expands again and gives the keyboard the host's toggle.
    fireEvent.click(within(screen.getByTestId(`${LIST}-grid`)).getByRole('button', { name: 'Hide the 2 guest VMs of hv-3' }));
    fireEvent.click(within(screen.getByTestId(`${LIST}-grid`)).getByRole('button', { name: '2 guest VMs hidden — click to expand' }));
    expect(cards()).toEqual(['pc-1', 'hv-3', 'vm-2', 'vm-5']);
    await waitFor(() => expect(screen.getByTestId(`${LIST}-vm-toggle-${uuid(3)}`)).toHaveFocus());
    expect(openCard).not.toHaveBeenCalled();
  });
});
