import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FilterConditionGroup } from '@breeze/shared';

import '../../../lib/i18n';
import { fetchWithAuth, useAuthStore } from '../../../stores/auth';
import { useOrgStore } from '../../../stores/orgStore';
import { DeviceListView, type DeviceListViewProps } from './DeviceListView';
import { navigateTo } from '@/lib/navigation';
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
const granted = vi.hoisted(() => ({ all: true }));
vi.mock('../../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: () => granted.all }),
}));
vi.mock('../DeviceFilterToolbar', () => ({
  DeviceFilterToolbar: ({ value }: { value: FilterConditionGroup | null }) => (
    <div data-testid="toolbar-stub" data-filter={JSON.stringify(value)} />
  ),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const LIST = 'devices-list-v2';
const COUNTS = { agent: 5, network: 2, manual: 1 };

function renderView(overrides: Partial<DeviceListViewProps> = {}) {
  const props: DeviceListViewProps = { context: { scope: 'all' }, handlers: {}, messagingEnabled: false, ...overrides };
  return render(<DeviceListView {...props} />);
}

const table = () => screen.getByTestId(`${LIST}-table`);
const findRow = async (hostname: string) => {
  await screen.findByTestId(`${LIST}-table`);
  return within(table()).findByText(hostname);
};

beforeEach(() => {
  granted.all = true;
  fetchMock.mockReset();
  window.history.replaceState(null, '', '/devices');
  window.localStorage.clear();
  useAuthStore.setState({
    user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: [{ resource: '*', action: '*' }] },
  } as never);
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, error: null, organizationsLoaded: true, organizations: [] } as never);
});

describe('DeviceListView: device classes', () => {
  it('sends the class named in the URL', async () => {
    const server = serveDeviceList(fetchMock, () => ({ rows: [summary(1)], total: 1, classCounts: COUNTS }));
    window.history.replaceState(null, '', '/devices#class=network');
    renderView();
    await findRow('host-1');
    expect(server.queries[0]!.class).toBe('network');
  });

  it('opens on agents when the URL names no class', async () => {
    const server = serveDeviceList(fetchMock, () => ({ rows: [summary(1)], total: 1, classCounts: COUNTS }));
    renderView();
    await findRow('host-1');
    expect(server.queries[0]!.class).toBe('agent');
  });

  it('opens on the host\'s default class when the URL names none, and the segment shows it pressed (#14565)', async () => {
    const server = serveDeviceList(fetchMock, () => ({ rows: [summary(1)], total: 1, classCounts: COUNTS }));
    renderView({ defaultClass: 'all' });
    await findRow('host-1');
    expect(server.queries[0]!.class).toBe('all');
    expect(await screen.findByTestId('device-class-segment-all')).toHaveAttribute('aria-pressed', 'true');
  });

  it('a class in the URL wins over the host\'s default class (#14565)', async () => {
    const server = serveDeviceList(fetchMock, () => ({ rows: [summary(1)], total: 1, classCounts: COUNTS }));
    window.history.replaceState(null, '', '/devices#class=network');
    renderView({ defaultClass: 'all' });
    await findRow('host-1');
    expect(server.queries[0]!.class).toBe('network');
  });

  it('picking Agent under a default of All is written to the URL and kept (#14565)', async () => {
    const server = serveDeviceList(fetchMock, () => ({ rows: [summary(1)], total: 1, classCounts: COUNTS }));
    renderView({ defaultClass: 'all' });
    await findRow('host-1');
    fireEvent.click(await screen.findByTestId('device-class-segment-agent'));
    await waitFor(() => expect(server.queries.at(-1)!.class).toBe('agent'));
    expect(window.location.hash).toContain('class=agent');
  });

  it('the class segment shows the server class counts, with All as their sum', async () => {
    serveDeviceList(fetchMock, () => ({ rows: [summary(1)], total: 5, classCounts: COUNTS }));
    renderView();
    await findRow('host-1');
    const segment = await screen.findByTestId('device-class-segment');
    expect(within(segment).getByTestId('device-class-segment-agent')).toHaveTextContent('5');
    expect(within(segment).getByTestId('device-class-segment-network')).toHaveTextContent('2');
    expect(within(segment).getByTestId('device-class-segment-manual')).toHaveTextContent('1');
    expect(within(segment).getByTestId('device-class-segment-all')).toHaveTextContent('8');
    expect(screen.getByTestId('device-class-segment-agent')).toHaveAttribute('aria-pressed', 'true');
  });

  it('"All" reads the server union of the three classes', async () => {
    const server = serveDeviceList(fetchMock, (q) => ({
      rows: q.class === 'all' ? [summary(1), summary(2, { class: 'network', hostname: 'printer-2' })] : [summary(1)],
      total: q.class === 'all' ? 8 : 5,
      classCounts: COUNTS,
    }));
    renderView();
    await findRow('host-1');
    fireEvent.click(await screen.findByTestId('device-class-segment-all'));
    await waitFor(() => expect(server.queries.at(-1)!.class).toBe('all'));
    expect(await within(table()).findByText('printer-2')).toBeInTheDocument();
    expect(window.location.hash).toContain('class=all');
  });

  it('keeps the last counts while a page turn reuses the total', async () => {
    serveDeviceList(fetchMock, (q) => ({
      rows: [summary(q.page)],
      total: 120,
      ...(q.includeTotal === false ? {} : { classCounts: { agent: 120, network: 3, manual: 0 } }),
    }));
    renderView();
    await findRow('host-1');
    fireEvent.click(screen.getByTestId(`${LIST}-pager-next`));
    await findRow('host-2');
    expect(screen.getByTestId('device-class-segment-network')).toHaveTextContent('3');
  });

  it('an agent-only fleet gets no class segment', async () => {
    serveDeviceList(fetchMock, () => ({ rows: [summary(1)], total: 1, classCounts: { agent: 1, network: 0, manual: 0 } }));
    renderView();
    await findRow('host-1');
    expect(screen.queryByTestId('device-class-segment')).toBeNull();
  });

  describe('the actions of a network asset', () => {
    const ROWS = (over: Record<string, unknown> = {}) => () => ({
      rows: [
        summary(1, { hostname: 'agent-box' }),
        summary(2, { class: 'network', hostname: 'printer-2', agentId: null, lanIp: '192.0.2.7', ...over }),
      ],
      total: 2,
      classCounts: COUNTS,
    });
    const mount = async (over: Record<string, unknown> = {}, props: Partial<DeviceListViewProps> = {}) => {
      serveDeviceList(fetchMock, ROWS(over));
      window.history.replaceState(null, '', '/devices#class=all');
      renderView({ handlers: { reboot: vi.fn() }, networkAssetActions: true, ...props });
      await findRow('printer-2');
    };
    const inTable = () => within(table());

    it('a network row has the menu Discovery has: its page, its web page, its monitoring settings', async () => {
      await mount();
      fireEvent.click(inTable().getByTestId(`network-row-menu-${uuid(2)}`));
      expect(screen.getAllByRole('menuitem').map((item) => item.textContent?.trim())).toEqual([
        'Open network asset', 'Open Web UI', 'Edit monitoring settings',
      ]);
      expect(screen.getByTestId(`network-row-settings-${uuid(2)}`)).toHaveAttribute('href', `/devices/network/${uuid(2)}#overview/settings/monitoring`);
    });

    it('offers the web page where the row names none: the press finds out', async () => {
      await mount({ webPages: [] });
      expect(inTable().getByTestId(`network-row-open-web-ui-${uuid(2)}`)).toBeInTheDocument();
    });

    it('an agent row beside it keeps its own menu', async () => {
      await mount();
      expect(inTable().getByTestId(`${LIST}-menu-agent:${uuid(1)}`)).toBeInTheDocument();
      expect(inTable().queryByTestId(`network-row-menu-${uuid(1)}`)).toBeNull();
      expect(inTable().queryByTestId(`${LIST}-menu-network:${uuid(2)}`)).toBeNull();
    });

    it('leaves no empty column where no row has an action', async () => {
      granted.all = false;
      serveDeviceList(fetchMock, () => ({ rows: [summary(1, { hostname: 'agent-box' })], total: 1, classCounts: COUNTS }));
      renderView({ handlers: {}, networkAssetActions: true });
      await findRow('agent-box');
      const withOwn = within(table()).getAllByRole('columnheader').length;
      cleanup();
      renderView({ handlers: {} });
      await findRow('agent-box');
      expect(withOwn).toBe(within(table()).getAllByRole('columnheader').length);
    });

    it('a list that does not ask for them draws none', async () => {
      await mount({}, { networkAssetActions: undefined });
      expect(inTable().queryByTestId(`network-row-menu-${uuid(2)}`)).toBeNull();
    });
  });

  describe('opening network and manual rows (#14531)', () => {
    const MIXED = () => ({
      rows: [
        summary(1, { hostname: 'agent-box' }),
        summary(2, { class: 'network', hostname: 'printer-2', agentId: null }),
        summary(3, { class: 'manual', hostname: 'ups-3', agentId: null }),
      ],
      total: 3,
      classCounts: COUNTS,
    });
    beforeEach(() => vi.mocked(navigateTo).mockReset());

    it('a network row\'s name links to its network page, and a click opens it', async () => {
      serveDeviceList(fetchMock, MIXED);
      window.history.replaceState(null, '', '/devices#class=all');
      renderView();
      const name = await findRow('printer-2');
      const link = name.closest('a');
      expect(link).not.toBeNull();
      expect(link).toHaveAttribute('href', `/devices/network/${uuid(2)}`);
      fireEvent.click(link!);
      expect(navigateTo).toHaveBeenCalledWith(`/devices/network/${uuid(2)}`);
    });

    it('Enter on a network row opens its network page', async () => {
      serveDeviceList(fetchMock, MIXED);
      window.history.replaceState(null, '', '/devices#class=all');
      // A bulk handler gives the rows their checkboxes, where Enter opens the row.
      renderView({ handlers: { reboot: vi.fn() } });
      await findRow('printer-2');
      const box = within(table()).getByTestId(`${LIST}-table-select-network:${uuid(2)}`);
      box.focus();
      fireEvent.keyDown(box, { key: 'Enter' });
      expect(navigateTo).toHaveBeenCalledTimes(1);
      expect(navigateTo).toHaveBeenCalledWith(`/devices/network/${uuid(2)}`);
    });

    it('a manual row\'s name opens it through onOpenManualRow, by click and by Enter', async () => {
      serveDeviceList(fetchMock, MIXED);
      window.history.replaceState(null, '', '/devices#class=all');
      const onOpenManualRow = vi.fn();
      renderView({ onOpenManualRow, handlers: { reboot: vi.fn() } });
      const name = await findRow('ups-3');
      const button = name.closest('button');
      expect(button).not.toBeNull();
      fireEvent.click(button!);
      expect(onOpenManualRow).toHaveBeenCalledTimes(1);
      expect(onOpenManualRow.mock.calls[0]![0]).toMatchObject({ id: uuid(3), class: 'manual' });

      const box = within(table()).getByTestId(`${LIST}-table-select-manual:${uuid(3)}`);
      box.focus();
      fireEvent.keyDown(box, { key: 'Enter' });
      expect(onOpenManualRow).toHaveBeenCalledTimes(2);
      expect(box).not.toBeChecked();
      expect(navigateTo).not.toHaveBeenCalled();
    });

    it('without onOpenManualRow a manual row\'s name stays plain text, and an agent row still links to its device', async () => {
      serveDeviceList(fetchMock, MIXED);
      window.history.replaceState(null, '', '/devices#class=all');
      renderView();
      const manual = await findRow('ups-3');
      expect(manual.closest('a, button')).toBeNull();
      expect(within(table()).getByText('agent-box').closest('a')).toHaveAttribute('href', `/devices/${uuid(1)}`);
    });
  });

  it('in "All", a column outside the common projection cannot be sorted and says why', async () => {
    serveDeviceList(fetchMock, () => ({ rows: [summary(1)], total: 8, classCounts: COUNTS }));
    window.history.replaceState(null, '', '/devices#class=all');
    renderView();
    await findRow('host-1');
    // The device name sorts across all three classes.
    expect(screen.getByTestId(`${LIST}-table-sort-hostname`)).toBeInTheDocument();
    // The OS column has no value for network and manual rows.
    expect(screen.queryByTestId(`${LIST}-table-sort-os`)).toBeNull();
    const header = screen.getByTestId(`${LIST}-table-sort-disabled-os`);
    expect(header).toHaveAttribute('title', expect.stringMatching(/\S/));
    expect(within(header).getByText(header.getAttribute('title')!)).toBeInTheDocument();
  });

  it('a sort the class cannot take is not sent, so the server never answers 400 for it', async () => {
    const server = serveDeviceList(fetchMock, () => ({ rows: [summary(1)], total: 8, classCounts: COUNTS }));
    window.history.replaceState(null, '', '/devices#class=all&sort=os.asc');
    renderView();
    await findRow('host-1');
    expect(server.queries[0]!.class).toBe('all');
    expect(server.queries[0]!.sort).toBeUndefined();
  });

  it('switching to a class that cannot take the sort drops it from the URL, with no extra request (#14316)', async () => {
    const server = serveDeviceList(fetchMock, () => ({ rows: [summary(1)], total: 8, classCounts: COUNTS }));
    window.history.replaceState(null, '', '/devices#class=agent&sort=os.asc');
    renderView();
    await findRow('host-1');
    expect(server.queries[0]!.sort).toEqual({ key: 'os', dir: 'asc' });
    const before = server.queries.length;
    fireEvent.click(await screen.findByTestId('device-class-segment-all'));
    await waitFor(() => expect(server.queries.at(-1)!.class).toBe('all'));
    await waitFor(() => expect(window.location.hash).not.toContain('sort='));
    expect(window.location.hash).toContain('class=all');
    // Let any request the clear might start go out before counting.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(server.queries.length).toBe(before + 1);
    expect(server.queries.at(-1)!.sort).toBeUndefined();
  });

  it('a saved sort the class cannot take stays saved, and is not written into the URL (#14316)', async () => {
    window.localStorage.setItem(
      'breeze.list.u1.devices',
      JSON.stringify({ v: 1, pageSize: 50, columns: [{ id: 'hostname', visible: true }, { id: 'os', visible: true }], sort: { key: 'os', dir: 'asc' } }),
    );
    const server = serveDeviceList(fetchMock, () => ({ rows: [summary(1)], total: 8, classCounts: COUNTS }));
    window.history.replaceState(null, '', '/devices#class=all');
    renderView();
    await findRow('host-1');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(server.queries.every((q) => q.sort === undefined)).toBe(true);
    expect(window.location.hash).not.toContain('sort=');
    expect(JSON.parse(window.localStorage.getItem('breeze.list.u1.devices')!).sort).toEqual({ key: 'os', dir: 'asc' });
    // Back on agents the saved sort applies again, and a copied link carries it.
    fireEvent.click(await screen.findByTestId('device-class-segment-agent'));
    await waitFor(() => expect(server.queries.at(-1)!.class).toBe('agent'));
    await waitFor(() => expect(server.queries.at(-1)!.sort).toEqual({ key: 'os', dir: 'asc' }));
    await waitFor(() => expect(window.location.hash).toContain('sort=os.asc'));
  });

  it('a link to another class keeps a sort that class takes, though agents do not (#14316)', async () => {
    const server = serveDeviceList(fetchMock, () => ({ rows: [summary(1)], total: 1, classCounts: COUNTS }));
    window.history.replaceState(null, '', '/devices#class=manual&sort=type.asc');
    renderView();
    await findRow('host-1');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(server.queries.every((q) => q.class === 'manual')).toBe(true);
    expect(server.queries.at(-1)!.sort).toEqual({ key: 'type', dir: 'asc' });
    expect(window.location.hash).toContain('sort=type.asc');
  });

  it('on agents the same column sorts', async () => {
    const server = serveDeviceList(fetchMock, () => ({ rows: [summary(1)], total: 5, classCounts: COUNTS }));
    window.history.replaceState(null, '', '/devices#class=agent&sort=os.asc');
    renderView();
    await findRow('host-1');
    expect(server.queries[0]!.sort).toEqual({ key: 'os', dir: 'asc' });
    expect(screen.getByTestId(`${LIST}-table-sort-os`)).toBeInTheDocument();
  });

  it('on agents, an asset-only column (Type, Asset tag, Location, Source) cannot be sorted and says why (#14049)', async () => {
    window.localStorage.setItem(
      'breeze.list.u1.devices',
      JSON.stringify({
        v: 1,
        pageSize: 50,
        columns: ['hostname', 'type', 'assetTag', 'location', 'source', 'os'].map((id) => ({ id, visible: true })),
      }),
    );
    serveDeviceList(fetchMock, () => ({ rows: [summary(1)], total: 5, classCounts: COUNTS }));
    renderView();
    await findRow('host-1');
    for (const id of ['type', 'assetTag', 'location', 'source']) {
      expect(screen.queryByTestId(`${LIST}-table-sort-${id}`), id).toBeNull();
      expect(screen.getByTestId(`${LIST}-table-sort-disabled-${id}`)).toHaveAttribute('title', expect.stringMatching(/\S/));
    }
    expect(screen.getByTestId(`${LIST}-table-sort-os`)).toBeInTheDocument();
  });

  it('a saved sort the server refuses falls back to the default order, is cleared, and the list shows (#14049)', async () => {
    window.localStorage.setItem(
      'breeze.list.u1.devices',
      JSON.stringify({ v: 1, pageSize: 50, columns: [{ id: 'hostname', visible: true }], sort: { key: 'custom.gone', dir: 'asc' } }),
    );
    const server = serveDeviceList(fetchMock, (q) =>
      q.sort
        ? json({ error: 'Unknown sort key: custom.gone', code: 'INVALID_LIST_QUERY', details: { path: ['sort', 'key'] } }, 400)
        : { rows: [summary(1)], total: 1, classCounts: COUNTS },
    );
    renderView();
    await findRow('host-1');
    expect(server.queries[0]!.sort).toEqual({ key: 'custom.gone', dir: 'asc' });
    expect(server.queries.at(-1)!.sort).toBeUndefined();
    expect(server.queries.filter((q) => q.sort)).toHaveLength(1);
    expect(JSON.parse(window.localStorage.getItem('breeze.list.u1.devices')!).sort).toBeUndefined();
    expect(window.location.hash).not.toContain('sort=');
  });
});
