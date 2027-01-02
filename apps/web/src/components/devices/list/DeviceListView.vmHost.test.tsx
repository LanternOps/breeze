/**
 * The Devices list nests the guest VMs of a VM host under their host, within
 * the page shown (#14460), as the earlier list did (#2308).
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceSummary, FilterConditionGroup } from '@breeze/shared';

import '../../../lib/i18n';
import { navigateTo } from '@/lib/navigation';
import { fetchWithAuth, useAuthStore } from '../../../stores/auth';
import { useOrgStore } from '../../../stores/orgStore';
import { DeviceListView, type DeviceListViewProps, type DeviceLiveEvent } from './DeviceListView';
import { serveDeviceList, summary, uuid } from './deviceListTestKit';

vi.mock('../../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('../../../lib/listPreferences', () => ({
  saveListPreferences: vi.fn((_listId: string, prefs: unknown) => Promise.resolve(prefs)),
}));
vi.mock('../../../lib/downloadBlob', () => ({ downloadBlob: vi.fn() }));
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
  DeviceFilterToolbar: ({ value, onChange }: { value: FilterConditionGroup | null; onChange: (next: FilterConditionGroup | null) => void }) => (
    <div data-testid="toolbar-stub" data-filter={JSON.stringify(value)}>
      <button
        type="button"
        onClick={() => onChange({ operator: 'AND', conditions: [{ field: 'hostname', operator: 'contains', value: 'hv' }] })}
      >
        stub: hosts only
      </button>
      <button type="button" onClick={() => onChange(null)}>
        stub: clear
      </button>
    </div>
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

  it('collapsing a host hides its guests behind one line, unticks them, and "select page" skips them', async () => {
    await show([host(3), guest(2), guest(5), summary(4, { hostname: 'pc-4' })]);
    fireEvent.click(tickOf(2));
    fireEvent.click(tickOf(4));
    expect(screen.getByTestId(`${LIST}-bulk-count`)).toHaveTextContent('2 selected');

    const toggle = within(table()).getByTestId(`${LIST}-vm-toggle-${uuid(3)}`);
    expect(toggle).toHaveAttribute('data-print', 'keep'); // The number of guests is read on paper.
    fireEvent.click(toggle);
    expect(drawn()).toEqual(['hv-3', 'pc-4']);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(toggle).toHaveAccessibleName('Show the 2 guest VMs of hv-3');
    const line = within(table()).getByTestId(`${LIST}-table-after-agent:${uuid(3)}`);
    const expand = within(line).getByRole('button', { name: '2 guest VMs hidden — click to expand' });
    // The line is a control of its own, reachable with Tab.
    expect(expand).not.toHaveAttribute('tabindex', '-1');
    expect(screen.getByTestId(`${LIST}-bulk-count`)).toHaveTextContent('1 selected');

    fireEvent.click(screen.getByTestId(`${LIST}-table-select-page`));
    expect(screen.getByTestId(`${LIST}-bulk-count`)).toHaveTextContent('2 selected');
    expect(tickOf(3)).toBeChecked();
    expect(tickOf(4)).toBeChecked();

    fireEvent.click(expand);
    expect(drawn()).toEqual(['hv-3', 'vm-2', 'vm-5', 'pc-4']);
    // The line is gone: the keyboard lands on the host's toggle, not the page.
    await waitFor(() => expect(within(table()).getByTestId(`${LIST}-vm-toggle-${uuid(3)}`)).toHaveFocus());
    expect(screen.queryByTestId(`${LIST}-table-after-agent:${uuid(3)}`)).toBeNull();
    expect(within(table()).getByTestId(`${LIST}-vm-toggle-${uuid(3)}`)).toHaveAttribute('aria-expanded', 'true');
    // Expanding shows the guests unticked.
    expect(tickOf(2)).not.toBeChecked();
    expect(tickOf(5)).not.toBeChecked();
    expect(screen.getByTestId(`${LIST}-bulk-count`)).toHaveTextContent('2 selected');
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
    expect(screen.getByTestId(`${LIST}-bulk-count`)).toHaveTextContent('1 selected');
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

  it('a Shift range in the grid over a host with folded guests takes only the drawn cards', async () => {
    serveDeviceList(fetchMock, () => ({ rows: [summary(1, { hostname: 'pc-1' }), host(3), guest(2), guest(5), summary(4, { hostname: 'pc-4' })], total: 5 }));
    renderView({ gridCard: (row) => <div key={row.rowId} data-testid={`card-${row.hostname}`}>{row.hostname}</div> });
    const grid = await screen.findByTestId(`${LIST}-grid`);
    await within(grid).findByTestId('card-hv-3');
    fireEvent.click(within(grid).getByRole('button', { name: 'Hide the 2 guest VMs of hv-3' }));
    fireEvent.click(within(grid).getByRole('checkbox', { name: 'Select pc-1' }));
    fireEvent.click(within(grid).getByRole('checkbox', { name: 'Select pc-4' }), { shiftKey: true });
    expect(screen.getByTestId(`${LIST}-bulk-count`)).toHaveTextContent('3 selected');
    fireEvent.click(within(grid).getByRole('button', { name: 'Show the 2 guest VMs of hv-3' }));
    for (const name of ['pc-1', 'hv-3', 'pc-4']) expect(within(grid).getByRole('checkbox', { name: `Select ${name}` })).toBeChecked();
    for (const name of ['vm-2', 'vm-5']) expect(within(grid).getByRole('checkbox', { name: `Select ${name}` })).not.toBeChecked();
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

describe("DeviceListView: a VM host's guests that are not on the page (#14585)", () => {
  /** As the Devices page mounts it; other lists never name missing guests. */
  const DEVICES_PAGE: Partial<DeviceListViewProps> = { multibootGroups: true };
  const linkIn = (el: HTMLElement, n: number) => within(el).queryByTestId(`${LIST}-vm-missing-${uuid(n)}`);
  const toggleIn = (el: HTMLElement, n: number) => within(el).queryByTestId(`${LIST}-vm-toggle-${uuid(n)}`);
  const cards = () => screen.getByTestId(`${LIST}-cards`);

  async function showPage(rows: DeviceSummary[], overrides: Partial<DeviceListViewProps> = DEVICES_PAGE) {
    const server = serveDeviceList(fetchMock, () => ({ rows, total: rows.length }));
    const view = renderView(overrides);
    await within(await screen.findByTestId(`${LIST}-table`)).findAllByRole('row');
    return { server, ...view };
  }

  it('says how many are missing and links to the full list, in the table and the phone cards', async () => {
    await showPage([host(3, { vmGuestTotal: 5 }), guest(2), guest(5), summary(4, { hostname: 'pc-4', vmGuestTotal: null })]);
    for (const el of [table(), cards()]) {
      const link = linkIn(el, 3)!;
      expect(link).toHaveTextContent(/^\+3 not on this page$/);
      expect(link).toHaveAttribute('href', `/devices/${uuid(3)}#linked-profiles`);
      expect(link).toHaveAccessibleName('VM host hv-3: 5 guest VMs. Open the full list.');
      expect(link).toHaveAttribute('title', 'VM host hv-3: 5 guest VMs. Open the full list.');
      // After the toggle, before the name, whose own link keeps the row's keyboard focus.
      expect(toggleIn(el, 3)!.compareDocumentPosition(link)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
      expect(link.closest('[data-row-lead]')).not.toBeNull();
      expect(toggleIn(el, 3)).toHaveTextContent('2');
    }
    expect(screen.getAllByTestId(/-vm-missing-/)).toHaveLength(2);
  });

  it('with every guest missing the host has the link and no toggle, also with one guest in all', async () => {
    await showPage([summary(1, { hostname: 'pc-1' }), host(3, { vmGuestTotal: 1 })]);
    const link = linkIn(table(), 3)!;
    expect(link).toHaveTextContent('+1 not on this page');
    expect(link).toHaveAccessibleName('VM host hv-3: 1 guest VM. Open the full list.');
    expect(toggleIn(table(), 3)).toBeNull();
    expect(rowOf(3).className).not.toContain('border-l-primary/40');
    expect(drawn()).toEqual(['pc-1', 'hv-3']);
  });

  it.each([
    ['none is missing', [host(3, { vmGuestTotal: 2 }), guest(2), guest(5)]],
    ['the page holds more than the total read', [host(3, { vmGuestTotal: 1 }), guest(2), guest(5)]],
    ['the total is 0', [host(3, { vmGuestTotal: 0 })]],
    ['the total is null', [host(3, { vmGuestTotal: null })]],
    ['the field is absent, guests on the page', [host(3), guest(2), guest(5)]],
    ['the field is absent, no guest on the page', [host(3)]],
  ])('draws no link when %s', async (_name, rows) => {
    await showPage(rows);
    expect(screen.queryByTestId(/-vm-missing-/)).toBeNull();
    expect(toggleIn(table(), 3) !== null).toBe(rows.length > 1);
    expect(rowOf(3).querySelector('[data-row-lead]') !== null).toBe(rows.length > 1);
  });

  it('draws no link on a list other than the Devices lists', async () => {
    await showPage([host(3, { vmGuestTotal: 5 }), guest(2)], {});
    expect(toggleIn(table(), 3)).toHaveTextContent('1');
    expect(screen.queryByTestId(/-vm-missing-/)).toBeNull();
  });

  it('a collapsed host keeps the link beside the number of guests it hides', async () => {
    await showPage([host(3, { vmGuestTotal: 5 }), guest(2), guest(5), summary(4, { hostname: 'pc-4' })]);
    fireEvent.click(toggleIn(table(), 3)!);
    expect(drawn()).toEqual(['hv-3', 'pc-4']);
    expect(toggleIn(table(), 3)).toHaveTextContent('2');
    expect(linkIn(table(), 3)).toHaveTextContent('+3 not on this page');
    expect(within(table()).getByRole('button', { name: '2 guest VMs hidden — click to expand' })).toBeInTheDocument();
  });

  it('a collapsed host whose guests leave the page hides none, and is collapsed again when they are back', async () => {
    const all = [host(3, { vmGuestTotal: 2 }), guest(2), guest(5)];
    serveDeviceList(fetchMock, (query) => {
      const rows = query.filter ? all.slice(0, 1) : all;
      return { rows, total: rows.length };
    });
    renderView(DEVICES_PAGE);
    await screen.findByTestId(`${LIST}-table`);
    await waitFor(() => expect(toggleIn(table(), 3)).not.toBeNull());
    fireEvent.click(toggleIn(table(), 3)!);
    expect(drawn()).toEqual(['hv-3']);

    fireEvent.click(screen.getByText('stub: hosts only'));
    await waitFor(() => expect(linkIn(table(), 3)).toHaveTextContent('+2 not on this page'));
    expect(toggleIn(table(), 3)).toBeNull();
    expect(screen.queryByText(/hidden/)).toBeNull();
    expect(screen.queryByTestId(`${LIST}-table-after-agent:${uuid(3)}`)).toBeNull();

    fireEvent.click(screen.getByText('stub: clear'));
    await waitFor(() => expect(toggleIn(table(), 3)).toHaveAttribute('aria-expanded', 'false'));
    expect(drawn()).toEqual(['hv-3']);
    expect(screen.queryByTestId(/-vm-missing-/)).toBeNull();
  });

  it('Enter on the row opens the host, not the full list, with a toggle or without one', async () => {
    await showPage([host(3, { vmGuestTotal: 5 }), guest(2), host(7, { linkGroupId: 'vm-group-2', vmGuestTotal: 2 })]);
    for (const n of [3, 7]) {
      vi.mocked(navigateTo).mockClear();
      const missing = vi.fn((event: Event) => event.preventDefault());
      linkIn(table(), n)!.addEventListener('click', missing);
      fireEvent.keyDown(tickOf(n), { key: 'Enter' });
      expect(missing).not.toHaveBeenCalled();
      expect(navigateTo).toHaveBeenCalledWith(`/devices/${uuid(n)}`);
    }
  });

  it('takes no table row number, and "select page" ticks the rows drawn', async () => {
    await showPage([host(3, { vmGuestTotal: 5 }), guest(2), summary(4, { hostname: 'pc-4' })]);
    expect([3, 2, 4].map((n) => rowOf(n).getAttribute('aria-rowindex'))).toEqual(['2', '3', '4']);
    expect(screen.queryByTestId(`${LIST}-table-after-agent:${uuid(3)}`)).toBeNull();
    fireEvent.click(screen.getByTestId(`${LIST}-table-select-page`));
    expect(screen.getByTestId(`${LIST}-bulk-count`)).toHaveTextContent('3 selected');
  });

  it('the "This page" export holds the rows of the page and says nothing about missing guests', async () => {
    const { server } = await showPage([host(3, { vmGuestTotal: 5 }), guest(2)]);
    fireEvent.click(screen.getByTestId(`${LIST}-export`));
    const item = await screen.findByTestId(`${LIST}-export-page`);
    expect(item).not.toHaveTextContent(/folded|not on this page/);
    fireEvent.click(item);
    await waitFor(() => expect(server.calls.some((call) => call.url === '/devices/query/export')).toBe(true));
    const body = server.calls.find((call) => call.url === '/devices/query/export')!.body as { rowIds: string[] };
    expect(body.rowIds).toEqual([3, 2].map((n) => `agent:${uuid(n)}`));
  });

  it('stays through a live status event, and sends no request of its own', async () => {
    const listeners = new Set<(event: DeviceLiveEvent) => void>();
    const { server } = await showPage([host(3, { vmGuestTotal: 5 }), guest(2)], {
      ...DEVICES_PAGE,
      liveEvents: { subscribe: (l) => { listeners.add(l); return () => listeners.delete(l); } },
    });
    expect(listeners.size).toBe(1);
    act(() => listeners.forEach((l) => l({ type: 'device.offline', payload: { deviceId: uuid(3), status: 'offline' } })));
    await waitFor(() => expect(rowOf(3)).toHaveTextContent(/offline/i));
    expect(linkIn(table(), 3)).toHaveTextContent('+4 not on this page');
    expect(server.calls.filter((call) => call.url.includes('link-groups'))).toEqual([]);
  });

  it('the grid carries the link above the host card, outside it', async () => {
    const rows = [host(3, { vmGuestTotal: 4 }), guest(2), host(7, { linkGroupId: 'vm-group-2', vmGuestTotal: 2 })];
    serveDeviceList(fetchMock, () => ({ rows, total: rows.length }));
    const openCard = vi.fn();
    renderView({
      ...DEVICES_PAGE,
      gridCard: (row) => <div key={row.rowId} data-testid={`card-${row.hostname}`} onClick={() => openCard()}>{row.hostname}</div>,
    });
    const grid = await screen.findByTestId(`${LIST}-grid`);
    await within(grid).findByTestId('card-hv-3');
    expect(linkIn(grid, 3)).toHaveTextContent('+3 not on this page');
    expect(toggleIn(grid, 3)).toHaveTextContent('1');
    expect(linkIn(grid, 7)).toHaveTextContent('+2 not on this page');
    expect(linkIn(grid, 7)).toHaveAttribute('href', `/devices/${uuid(7)}#linked-profiles`);
    expect(toggleIn(grid, 7)).toBeNull();
    expect(screen.getByTestId('card-hv-7')).not.toContainElement(linkIn(grid, 7));
  });
});
