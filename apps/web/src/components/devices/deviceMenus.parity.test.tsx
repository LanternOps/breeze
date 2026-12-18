/**
 * #14030: the device menus read one registry (`list/deviceActions.ts`), so the
 * same device, for the same user, offers the same actions in each of them.
 *
 * Every item a menu draws from the registry carries `data-device-action="<id>"`.
 * The Devices list row menu (old list and the new `DeviceListView`) and the grid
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
import DeviceList from './DeviceList';
import { type Device } from './deviceTypes';
import { DeviceListView } from './list/DeviceListView';
import { DEVICE_ACTION_IDS } from './list/deviceActions';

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
vi.mock('@/lib/useMediaQuery', () => ({ useMediaQuery: () => state.phone }));
vi.mock('@/lib/moveOrgCapability', () => ({ useCanMoveDeviceOrg: () => false }));
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('./DeviceFilterToolbar', () => ({ DeviceFilterToolbar: () => null }));
vi.mock('../remote/ConnectDesktopButton', () => ({ default: () => null }));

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
const ROW_ONLY = ['terminal'];

function actionIds(root: ParentNode): string[] {
  const ids = new Set<string>();
  root.querySelectorAll('[data-device-action]').forEach((el) => ids.add(el.getAttribute('data-device-action') ?? ''));
  return [...ids].sort();
}

function cardActions(device: Device): string[] {
  render(<DeviceCard device={device} onAction={vi.fn()} />);
  fireEvent.click(screen.getByTestId(`device-${device.id}-actions-menu`));
  const ids = actionIds(document.body);
  cleanup();
  return ids;
}

function legacyRowActions(device: Device): string[] {
  // A removed device is listed only while the page shows removed devices.
  render(<DeviceList devices={[device]} onAction={vi.fn()} includeDecommissioned={device.status === 'decommissioned'} />);
  fireEvent.click(screen.getByTestId(`device-${device.id}-actions-menu`));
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

/** The new list's row menu for `base`, mounted with every action the Devices page hands it. */
async function newListRowActions(): Promise<string[]> {
  vi.mocked(fetchWithAuth).mockImplementation(async (url) =>
    url === '/devices/query'
      ? Response.json({
          data: [{ ...base, rowId: 'agent:' + base.id, class: 'agent' }],
          pagination: { page: 1, pageSize: 25, total: 1 },
          appliedSort: null,
          evaluatedAt: new Date().toISOString(),
        })
      : Response.json({}, { status: 404 }),
  );
  const handlers = Object.fromEntries(
    DEVICE_ACTION_IDS.filter((id) => !['connect', 'view', 'edit'].includes(id)).map((id) => [id, vi.fn()]),
  );
  render(<DeviceListView context={{ scope: 'all' }} handlers={handlers as never} messagingEnabled />);
  const table = within(await screen.findByTestId('devices-list-v2-table'));
  await table.findAllByText(base.hostname);
  // A row with no action left draws no menu button.
  const trigger = table.queryByTestId('devices-list-v2-menu-agent:' + base.id);
  if (!trigger) {
    cleanup();
    return [];
  }
  fireEvent.click(trigger);
  const prefix = 'devices-list-v2-action-';
  const suffix = '-agent:' + base.id;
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
  it('offers the same actions in the row menu and the card menu for an online device', () => {
    const expected = ['decommission', 'edit-details', 'maintenance-on', 'move-site', 'reboot', 'run-script', 'start-chat', 'terminal'];
    expect(legacyRowActions(base)).toEqual(expected);
    expect(cardActions(base)).toEqual(expected);
  });

  it('offers Wake, Move to site and maintenance on the card as on the row (offline, wake allowed)', () => {
    const offline: Device = { ...base, status: 'offline' };
    const row = legacyRowActions(offline);
    expect(row).toEqual(expect.arrayContaining(['wake', 'move-site', 'maintenance-on']));
    expect(cardActions(offline)).toEqual(row);
  });

  it.each([
    ['in maintenance', { status: 'maintenance' }],
    ['removed', { status: 'decommissioned' }],
    ['offline, wake hidden by the server', { status: 'offline', wakeAvailability: { ...base.wakeAvailability!, show: false, state: 'no_peer' } }],
  ] as const)('keeps the row and card menus equal for a device %s', (_label, patch) => {
    const device = { ...base, ...patch } as Device;
    const row = legacyRowActions(device);
    expect(row.length).toBeGreaterThan(0);
    expect(cardActions(device)).toEqual(row);
  });

  it('leaves out every action a read-only user may not run, in every menu', async () => {
    state.granted = READ_ONLY;
    expect(cardActions(base)).toEqual([]);
    expect(legacyRowActions(base)).toEqual([]);
    expect(pageActions(base)).toEqual([]);
    expect(await newListRowActions()).toEqual([]);
  });

  it('offers every row action on the device page except the row-only ones', () => {
    const row = legacyRowActions(base);
    const page = pageActions(base);
    const shared = row.filter((id) => !ROW_ONLY.includes(id));
    expect(page).toEqual(expect.arrayContaining(shared));
    expect(page.filter((id) => ROW_ONLY.includes(id))).toEqual([]);
  });

  describe.each(['compact', 'phone'])('%s device page', variant => {
    it.each(['online', 'offline', 'maintenance', 'decommissioned'] as const)('offers every shared action for a %s device', status => {
      const device = { ...base, status };
      const shared = legacyRowActions(device).filter(id => !ROW_ONLY.includes(id));
      state.phone = variant === 'phone';
      render(<DeviceActions device={device} compact={variant === 'compact'} onAction={vi.fn()} />);
      fireEvent.click(screen.getByTestId(state.phone ? 'device-actions-sheet-trigger' : 'device-actions-menu'));
      const page = actionIds(document.body);
      expect(page).toEqual(expect.arrayContaining(shared));
      expect(page.filter(id => ROW_ONLY.includes(id))).toEqual([]);
    });
  });

  it('offers Wake on the device page when the row offers it', () => {
    const offline: Device = { ...base, status: 'offline' };
    expect(legacyRowActions(offline)).toContain('wake');
    expect(pageActions(offline)).toContain('wake');
  });

  it('the new list row menu offers the same actions as the old row menu', async () => {
    const v2 = await newListRowActions();
    expect(v2).toEqual(legacyRowActions(base));
  });
});
