/**
 * #14030: the device menus read one registry (`list/deviceActions.ts`), so the
 * same device, for the same user, offers the same actions in each of them.
 *
 * Every item a menu draws from the registry carries `data-device-action="<id>"`.
 * The Devices list row menu (`DeviceListView`) and the grid
 * card offer exactly the registry's row actions for the device; the device page
 * offers every registry action that is on both the row and the record surface,
 * and none that is on the row surface only.
 */
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getAssistRecipients } from '@/lib/assistRecipients';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import DeviceActions from './DeviceActions';
import DeviceCard from './DeviceCard';
import { type Device } from './deviceTypes';
import { DeviceListView } from './list/DeviceListView';
import { DEVICE_ACTION_IDS } from './list/deviceActions';
import { DEVICE_RECORD_ONLY_ACTION_IDS } from './list/deviceRecordActions';

const state = vi.hoisted(() => ({
  phone: false,
  granted: (_r: string, _a: string): boolean => true,
}));
vi.mock('@/lib/permissions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/permissions')>()),
  usePermissions: () => ({ permissions: [], can: (r: string, a: string) => state.granted(r, a) }),
}));
vi.mock('@/lib/featureFlags', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/featureFlags')>()),
  ENABLE_ENDPOINT_MESSAGING: true,
}));
vi.mock('@/lib/assistRecipients', () => ({ getAssistRecipients: vi.fn() }));
vi.mock('@/hooks/useMediaQuery', () => ({ useMediaQuery: () => state.phone }));
vi.mock('@/lib/moveOrgCapability', () => ({ useCanMoveDeviceOrg: () => false }));
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('./DeviceFilterToolbar', () => ({ DeviceFilterToolbar: () => null }));
vi.mock('../remote/ConnectDesktopButton', () => ({
  // At phone width it draws the page's menu around its own item.
  default: ({ renderMenu }: { renderMenu?: (item: object) => unknown }) => renderMenu?.({ label: 'Connect Desktop', start: vi.fn() }) ?? null,
}));

const base: Device = {
  id: '00000000-0000-4000-8000-000000000001',
  hostname: 'desk',
  status: 'online',
  orgId: 'org',
  orgName: 'Org',
  siteId: 'site',
  siteName: 'Office',
  os: 'linux',
  osVersion: '1',
  cpuPercent: 10,
  ramPercent: 20,
  tags: [],
  lastSeen: new Date().toISOString(),
  agentVersion: '1.0.0',
  wakeAvailability: { show: true, mode: 'always', state: 'ready', testWakeAllowed: false, flaggedTimeouts: false },
};

const ALL = () => true;
const READ_ONLY = (r: string, a: string) => r === 'devices' && a === 'read';

/** Registry actions the device page leaves to its own live-session controls (Connect, Remote tools). */
const ROW_ONLY = ['terminal', 'connect-with'];

function actionIds(root: ParentNode): string[] {
  const ids = new Set<string>();
  root.querySelectorAll('[data-device-action]').forEach((el) => ids.add(el.getAttribute('data-device-action') ?? ''));
  return [...ids].sort();
}

function cardActions(device: Device): string[] {
  render(<DeviceCard device={device} onAction={vi.fn()} />);
  // Like a table row, a card with no action left draws no menu button.
  const trigger = screen.queryByTestId(`device-${device.id}-actions-menu`);
  if (!trigger) {
    cleanup();
    return [];
  }
  fireEvent.click(trigger);
  const ids = actionIds(document.body);
  cleanup();
  return ids;
}

/** Every registry item the desktop device page draws: header buttons, the Power menu and the "…" menu. */
function pageActions(device: Device): string[] {
  render(<DeviceActions device={device} onAction={vi.fn()} />);
  const ids = new Set(actionIds(document.body));
  for (const trigger of ['device-power-menu', 'device-actions-menu']) {
    const button = screen.queryByTestId(trigger);
    if (!button || button.getAttribute('aria-disabled') === 'true') continue;
    fireEvent.click(button);
    actionIds(document.body).forEach((id) => ids.add(id));
    fireEvent.click(button);
  }
  cleanup();
  return [...ids].sort();
}

const rowActions = (device: Device) => newListRowActions(device);

/** The new list's row menu for `base`, mounted with every action the Devices page hands it. */
async function mountList(device: Device) {
  vi.mocked(fetchWithAuth).mockImplementation(async (url) =>
    url === '/devices/query'
      ? Response.json({
          data: [{ ...device, rowId: 'agent:' + device.id, class: 'agent', lastSeenAt: device.lastSeen }],
          pagination: { page: 1, pageSize: 25, total: 1 },
          appliedSort: null,
          evaluatedAt: new Date().toISOString(),
        })
      : Response.json({}, { status: 404 }),
  );
  // The record page's own actions are handed over too: the list must not draw them (#14902).
  const handlers = Object.fromEntries(
    [...DEVICE_ACTION_IDS, ...DEVICE_RECORD_ONLY_ACTION_IDS].filter((id) => !['connect', 'view', 'edit'].includes(id)).map((id) => [id, vi.fn()]),
  );
  render(<DeviceListView context={{ scope: 'all' }} handlers={handlers as never} messagingEnabled />);
  const table = within(await screen.findByTestId('devices-list-v2-table'));
  await table.findAllByText(device.hostname);
  return table;
}

async function newListRowActions(device: Device = base): Promise<string[]> {
  const table = await mountList(device);
  // A row with no action left draws no menu button.
  const trigger = table.queryByTestId('devices-list-v2-menu-agent:' + device.id);
  if (!trigger) {
    cleanup();
    return [];
  }
  fireEvent.click(trigger);
  const prefix = 'devices-list-v2-action-';
  const suffix = '-agent:' + device.id;
  const ids = [...document.body.querySelectorAll(`[data-testid^="${prefix}"]`)]
    .map((el) => el.getAttribute('data-testid') ?? '')
    .filter((id) => id.endsWith(suffix))
    .map((id) => id.slice(prefix.length, -suffix.length))
    .sort();
  cleanup();
  return ids;
}

beforeEach(() => {
  state.phone = false;
  state.granted = ALL;
  vi.mocked(getAssistRecipients).mockReset().mockResolvedValue({ available: true, recipients: [] } as never);
  useAuthStore.setState({ user: { id: 'u', permissions: [{ resource: '*', action: '*' }] } } as never);
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, organizationsLoaded: true, organizations: [] } as never);
});
afterEach(cleanup);

describe('one registry for the device menus (#14030)', () => {
  it('offers the same actions in the row menu and the card menu for an online device', async () => {
    const expected = ['add-to-group', 'connect-with', 'decommission', 'deploy-software', 'edit-details', 'lock', 'maintenance-on', 'move-site', 'reboot', 'run-script', 'send-message', 'shutdown', 'start-chat', 'terminal'];
    expect(await rowActions(base)).toEqual(expected);
    expect(cardActions(base)).toEqual(expected);
  });

  it('offers Wake, Move to site and maintenance on the card as on the row (offline, wake allowed)', async () => {
    const offline: Device = { ...base, status: 'offline' };
    const row = await rowActions(offline);
    expect(row).toEqual(expect.arrayContaining(['wake', 'move-site', 'maintenance-on']));
    expect(cardActions(offline)).toEqual(row);
  });

  it.each([
    ['in maintenance', { status: 'maintenance' }],
    ['removed', { status: 'decommissioned' }],
    ['offline, wake hidden by the server', { status: 'offline', wakeAvailability: { ...base.wakeAvailability!, show: false, state: 'no_peer' } }],
  ] as const)('keeps the row and card menus equal for a device %s', async (_label, patch) => {
    const device = { ...base, ...patch } as Device;
    const row = await rowActions(device);
    expect(row.length).toBeGreaterThan(0);
    expect(cardActions(device)).toEqual(row);
  });

  it('leaves out every action a read-only user may not run, in every menu', async () => {
    state.granted = READ_ONLY;
    expect(cardActions(base)).toEqual([]);
    expect(await rowActions(base)).toEqual([]);
    expect(pageActions(base)).toEqual([]);
  });

  it('offers every row action on the device page except the row-only ones', async () => {
    const row = await rowActions(base);
    const page = pageActions(base);
    const shared = row.filter((id) => !ROW_ONLY.includes(id));
    expect(page).toEqual(expect.arrayContaining(shared));
    expect(page.filter((id) => ROW_ONLY.includes(id))).toEqual([]);
  });

  describe('device page at phone width', () => {
    it.each(['online', 'offline', 'maintenance', 'decommissioned'] as const)('offers every shared action for a %s device', async status => {
      const device = { ...base, status };
      const shared = (await rowActions(device)).filter(id => !ROW_ONLY.includes(id));
      state.phone = true;
      render(<DeviceActions device={device} onAction={vi.fn()} />);
      fireEvent.click(screen.getByTestId('device-actions-menu'));
      const page = actionIds(document.body);
      expect(page).toEqual(expect.arrayContaining(shared));
      expect(page.filter(id => ROW_ONLY.includes(id))).toEqual([]);
    });
  });

  it('draws none of the record page\'s own actions on the row, the card or the bulk bar (#14902)', async () => {
    const own: readonly string[] = DEVICE_RECORD_ONLY_ACTION_IDS;
    expect((await rowActions(base)).filter((id) => own.includes(id))).toEqual([]);
    expect(cardActions(base).filter((id) => own.includes(id))).toEqual([]);
    const table = await mountList(base);
    fireEvent.click(table.getByTestId('devices-list-v2-table-select-agent:' + base.id));
    const bar = await screen.findByTestId('devices-list-v2-bulk');
    const more = within(bar).queryByTestId('devices-list-v2-bulk-more');
    if (more) fireEvent.click(more);
    const bulk = [...document.body.querySelectorAll('[data-testid^="devices-list-v2-bulk-action-"]')]
      .map((el) => el.getAttribute('data-testid')!.slice('devices-list-v2-bulk-action-'.length));
    expect(bulk).toContain('decommission'); // the whole bar was read
    expect(bulk.filter((id) => own.includes(id))).toEqual([]);
  });

  it('offers Wake on the device page when the row offers it', async () => {
    const offline: Device = { ...base, status: 'offline' };
    expect(await rowActions(offline)).toContain('wake');
    expect(pageActions(offline)).toContain('wake');
  });
});
