import '@/lib/i18n';

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceSummary } from '@breeze/shared';

import DevicesPage from './DevicesPage';
import { fetchWithAuth, handleSessionExpired } from '../../stores/auth';
import { useFeaturesStore } from '../../stores/featuresStore';
import type { DeviceListViewProps } from './list/DeviceListView';
import * as deviceActions from '../../services/deviceActions';
import { decodeFilterFromHash } from './filterUrl';
import { showToast } from '../shared/Toast';

// What is left of the old page-level suite after the old list went away
// (#13863): the grid card's single-device Wake, which the new list's bulk path
// does not cover, and the locale guard for the bulk confirm verbs. The rest of
// the page is covered by DevicesPage.listV2*.test.tsx.

vi.mock('@/lib/featureFlags', () => ({
  ENABLE_NETWORK_DEVICES_IN_LIST: true,
  ENABLE_ENDPOINT_AV_FEATURES: false,
  ENABLE_ENDPOINT_MESSAGING: true,
}));

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  handleSessionExpired: vi.fn(),
}));

vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: () => true }),
}));

vi.mock('../../hooks/useEventStream', () => ({
  useEventStream: () => ({ subscribe: vi.fn() }),
}));

// requestWakeCommand stays real (it goes through the mocked fetchWithAuth);
// the outcome watcher is stubbed so no poll loop starts.
vi.mock('../../services/deviceActions', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../services/deviceActions')>(),
  watchWakeOutcome: vi.fn(),
  fetchRemovalConfig: vi.fn(async () => ({ uninstallDrainWindowHours: 72 })),
}));

vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('@/lib/orgSwitch', () => ({ applyOrgSwitch: vi.fn(async () => {}) }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const orgStoreState = vi.hoisted(() => ({
  currentOrgId: null as string | null,
  currentPartnerId: null as string | null,
  allOrgs: true,
  lastOrgId: null as string | null,
  organizations: [] as Array<{ id: string; name: string }>,
  organizationsLoaded: true,
  error: null as string | null,
}));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: Object.assign(
    (selector?: (s: typeof orgStoreState) => unknown) =>
      selector ? selector(orgStoreState) : orgStoreState,
    { getState: () => orgStoreState }
  )
}));

vi.mock('./filterUrl', () => ({
  decodeFilterFromHash: vi.fn(() => null),
  writeFilterToHash: vi.fn(),
  isFiltersV2Enabled: vi.fn(() => true),
}));

vi.mock('./ScriptPickerModal', () => ({ default: () => null }));
vi.mock('./AddDeviceModal', () => ({ default: () => null }));
vi.mock('./AddNetworkAssetModal', () => ({ default: () => null }));

// DeviceCard stub: re-emits the Wake kebab action the real card emits, so the
// grid path through handleDeviceAction is covered.
vi.mock('./DeviceCard', () => ({
  default: ({ device, onAction }: { device: { id: string; hostname: string }; onAction?: (action: string, device: unknown) => void }) => (
    <div data-testid={`device-card-${device.id}`}>
      {device.hostname}
      <button type="button" aria-label="card wake" data-testid={`card-wake-${device.id}`} onClick={() => onAction?.('wake', device)} />
    </div>
  ),
}));

// The new list is covered by its own suite; this stand-in records what the page hands it.
const listView = vi.hoisted(() => ({ props: null as null | DeviceListViewProps, rows: [] as unknown[] }));
vi.mock('./list/DeviceListView', () => ({
  DeviceListView: (props: DeviceListViewProps) => {
    listView.props = props;
    return (
      <div data-testid="device-list-v2-stub">
        <div data-testid="stub-toolbar-end">{props.toolbarEnd}</div>
        {props.gridCard ? (listView.rows as Parameters<NonNullable<typeof props.gridCard>>[0][]).map((row) => props.gridCard!(row)) : null}
      </div>
    );
  },
}));

function jsonResponse(payload: unknown, status = 200) {
  return { ok: status < 400, status, json: async () => payload } as unknown as Response;
}

const DEV_1 = '11111111-1111-4111-8111-111111111111';

function alpha(): DeviceSummary {
  return {
    rowId: `agent:${DEV_1}`, id: DEV_1, class: 'agent', orgId: 'org-1', orgName: 'Org One', siteId: 'site-1', siteName: 'Main',
    agentId: 'a1', hostname: 'host-alpha', displayName: null, status: 'offline', os: 'windows', osVersion: '11', osBuild: null,
    architecture: null, deviceRole: 'workstation', isHeadless: null, pendingReboot: null, cpuPercent: null,
    ramPercent: null, batteryStatus: null, cpuModel: null, cpuCores: null, ramTotalMb: null, diskTotalGb: null,
    serialNumber: null, productSku: null, hardwareModel: null, lastSeenAt: null, enrolledAt: null,
    agentVersion: null, watchdogVersion: null, helperVersion: null, agentServerUrl: null, wanIp: null, lanIp: null,
    tags: [], lastUser: null, uptimeSeconds: null, desktopAccess: null, activeVpns: null, reliabilityScore: null,
    hardwareHealth: null, linkGroupId: null, linkGroupRole: null,
  } as DeviceSummary;
}

/** Mount the page and hand its grid view the rows the way the new list does. */
async function mountGrid(rows: DeviceSummary[]) {
  useFeaturesStore.setState({ loaded: true, configOk: true, previewFeatures: ['device_list_v2'], load: async () => {} } as never);
  listView.rows = rows;
  render(<DevicesPage />);
  await screen.findByTestId('device-list-v2-stub');
  act(() => listView.props!.onRowsLoaded!(rows));
  fireEvent.click(screen.getByRole('button', { name: 'Grid view' }));
  await waitFor(() => expect(listView.props!.gridCard).toBeInstanceOf(Function));
}

beforeEach(() => {
  vi.clearAllMocks();
  listView.props = null;
  listView.rows = [];
  window.localStorage.clear();
  history.replaceState(null, '', '/devices');
  vi.mocked(decodeFilterFromHash).mockReturnValue(null);
  vi.mocked(fetchWithAuth).mockImplementation(async (url: string) => {
    if (url === '/orgs') return jsonResponse({ data: [{ id: 'org-1', name: 'Org One' }] });
    return jsonResponse({ data: [] });
  });
});

afterEach(() => {
  cleanup();
});

describe('DevicesPage — single-device Wake from the grid card', () => {
  it('on TARGET_ONLINE names the device and shows the server message', async () => {
    await mountGrid([alpha()]);
    vi.mocked(fetchWithAuth).mockResolvedValue(jsonResponse({ code: 'TARGET_ONLINE', error: 'Target device is already online.' }, 412));
    fireEvent.click(screen.getByTestId(`card-wake-${DEV_1}`));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'error', message: 'host-alpha: Target device is already online.' }));
    expect(showToast).toHaveBeenCalledTimes(1);
  });

  it('success toasts and starts the outcome watcher', async () => {
    vi.mocked(deviceActions.watchWakeOutcome).mockResolvedValue('aborted');
    await mountGrid([alpha()]);
    vi.mocked(fetchWithAuth).mockResolvedValue(jsonResponse({
      commandId: 'command-1', wakeAttemptId: 'attempt-1', type: 'wake_on_lan',
      relay: { hostname: 'relay-example' }, broadcast: '192.0.2.255',
    }, 202));
    fireEvent.click(screen.getByTestId(`card-wake-${DEV_1}`));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({
      type: 'success',
      message: expect.stringMatching(/Wake-on-LAN sent to .* via relay-example \(192\.0\.2\.255\)/),
    }));
    expect(deviceActions.watchWakeOutcome).toHaveBeenCalledWith(DEV_1, { signal: expect.any(AbortSignal) });
    expect(showToast).toHaveBeenCalledTimes(1);
  });

  it('uses the auth redirect without an error toast on a 401', async () => {
    await mountGrid([alpha()]);
    vi.mocked(fetchWithAuth).mockResolvedValue(jsonResponse({ error: 'Unauthorized' }, 401));
    fireEvent.click(screen.getByTestId(`card-wake-${DEV_1}`));
    await waitFor(() => expect(handleSessionExpired).toHaveBeenCalledTimes(1));
    expect(showToast).not.toHaveBeenCalled();
  });
});

describe('DevicesPage — bulk command confirm (#9032)', () => {
  it('every confirm-required action has a verb in the en locale', async () => {
    const { CONFIRM_REQUIRED_BULK_COMMANDS } = await import('./bulkActionGating');
    const en = (await import('../../locales/en/devices.json')).default as any;
    for (const a of CONFIRM_REQUIRED_BULK_COMMANDS) {
      const key = a === 'maintenance-off' ? 'maintenanceOff' : a;
      expect(en.devicesPage.confirmBulkCommand.verbs[key], a).toBeTruthy();
    }
  });
});

// #13204: the page's own Reboot / Safe Mode confirms carry the "Don't suspend
// BitLocker this time" box when the restart reaches a Windows device. Ticked,
// the request builder gets `{ bitLockerChoice: 'none' }`; unticked, it is
// called exactly as before. The choice lives in the pending dialog state, so
// it starts unticked on every open and never reaches another restart.
describe('DevicesPage — "Don\'t suspend BitLocker this time" (#13204)', () => {
  const box = () => screen.queryByTestId('restart-bitlocker-none') as HTMLInputElement | null;
  const macRaw = (id: string, hostname: string) => ({ ...rawDevice(id, hostname), osType: 'macos' });

  async function renderFleet(data: Array<ReturnType<typeof rawDevice>>) {
    vi.mocked(fetchAllDevices).mockResolvedValue({ data } as never);
    // The suite's default filter preview matches only DEV_1 and DEV_3; this
    // one matches the whole fleet, so every rendered row can be acted on.
    vi.mocked(fetchWithAuth).mockImplementation(async (url: string) => {
      if (url.startsWith('/filters/preview')) {
        return jsonResponse({
          data: { totalCount: data.length, deviceIds: data.map((d) => d.id), evaluatedAt: new Date().toISOString() },
        });
      }
      return jsonResponse({ data: [] });
    });
    render(<DevicesPage />);
    const list = await screen.findByTestId('device-list');
    await waitFor(() => expect(list.getAttribute('data-device-count')).toBe(String(data.length)));
  }

  describe('single device (row and grid confirm)', () => {
    it('a Windows row shows the box unticked; ticked, the reboot carries bitLockerChoice none', async () => {
      const { sendDeviceCommand } = await import('../../services/deviceActions');
      vi.mocked(sendDeviceCommand).mockResolvedValue({ delivery: 'delivered' } as never);
      await renderFleet([rawDevice(DEV_1, 'host-alpha')]);

      fireEvent.click(screen.getByTestId(`row-reboot-${DEV_1}`));
      await screen.findByTestId('confirm-device-action');
      expect(box()!.checked).toBe(false);
      fireEvent.click(box()!);
      fireEvent.click(screen.getByTestId('confirm-device-action'));

      await waitFor(() => expect(vi.mocked(sendDeviceCommand)).toHaveBeenCalledTimes(1));
      expect(vi.mocked(sendDeviceCommand)).toHaveBeenCalledWith(DEV_1, 'reboot', undefined, { bitLockerChoice: 'none' });
    });

    it('unticked, the reboot is sent exactly as before', async () => {
      const { sendDeviceCommand } = await import('../../services/deviceActions');
      vi.mocked(sendDeviceCommand).mockResolvedValue({ delivery: 'delivered' } as never);
      await renderFleet([rawDevice(DEV_1, 'host-alpha')]);

      fireEvent.click(screen.getByTestId(`row-reboot-${DEV_1}`));
      fireEvent.click(await screen.findByTestId('confirm-device-action'));

      await waitFor(() => expect(vi.mocked(sendDeviceCommand)).toHaveBeenCalledTimes(1));
      expect(vi.mocked(sendDeviceCommand).mock.calls[0]).toEqual([DEV_1, 'reboot']);
    });

    it('a macOS row gets no box', async () => {
      await renderFleet([macRaw(DEV_1, 'mac-alpha')]);
      fireEvent.click(screen.getByTestId(`row-reboot-${DEV_1}`));
      await screen.findByTestId('confirm-device-action');
      expect(box()).toBeNull();
    });

    it('after a ticked confirm, the next device\'s dialog starts unticked and sends no choice', async () => {
      const { sendDeviceCommand } = await import('../../services/deviceActions');
      vi.mocked(sendDeviceCommand).mockResolvedValue({ delivery: 'delivered' } as never);
      await renderFleet([rawDevice(DEV_1, 'host-alpha'), rawDevice(DEV_2, 'host-beta')]);

      fireEvent.click(screen.getByTestId(`row-reboot-${DEV_1}`));
      await screen.findByTestId('confirm-device-action');
      fireEvent.click(box()!);
      fireEvent.click(screen.getByTestId('confirm-device-action'));
      await waitFor(() => expect(vi.mocked(sendDeviceCommand)).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(screen.queryByTestId('confirm-device-action')).toBeNull());

      fireEvent.click(screen.getByTestId(`row-reboot-${DEV_2}`));
      await screen.findByTestId('confirm-device-action');
      expect(box()!.checked).toBe(false);
      fireEvent.click(screen.getByTestId('confirm-device-action'));
      await waitFor(() => expect(vi.mocked(sendDeviceCommand)).toHaveBeenCalledTimes(2));
      expect(vi.mocked(sendDeviceCommand).mock.calls[1]).toEqual([DEV_2, 'reboot']);
    });

    it('a ticked then cancelled dialog reopens unticked', async () => {
      await renderFleet([rawDevice(DEV_1, 'host-alpha')]);
      fireEvent.click(screen.getByTestId(`row-reboot-${DEV_1}`));
      await screen.findByTestId('confirm-device-action');
      fireEvent.click(box()!);
      fireEvent.click(screen.getByRole('button', { name: /cancel/i }));
      await waitFor(() => expect(screen.queryByTestId('confirm-device-action')).toBeNull());

      fireEvent.click(screen.getByTestId(`row-reboot-${DEV_1}`));
      await screen.findByTestId('confirm-device-action');
      expect(box()!.checked).toBe(false);
    });
  });

  describe('bulk confirm', () => {
    it('a mixed selection with one Windows device shows the box; ticked, the bulk reboot carries the choice', async () => {
      const { sendBulkCommand } = await import('../../services/deviceActions');
      vi.mocked(sendBulkCommand).mockResolvedValue({ commands: [{}, {}], failed: [], skipped: [] } as never);
      await renderFleet([rawDevice(DEV_1, 'host-alpha'), macRaw(DEV_2, 'mac-beta')]);

      fireEvent.click(screen.getByTestId('bulk-reboot'));
      await screen.findByTestId('confirm-bulk-command');
      expect(box()!.checked).toBe(false);
      fireEvent.click(box()!);
      fireEvent.click(screen.getByTestId('confirm-bulk-command'));

      await waitFor(() => expect(vi.mocked(sendBulkCommand)).toHaveBeenCalledTimes(1));
      const [ids, action, payload, options] = vi.mocked(sendBulkCommand).mock.calls[0];
      expect([...(ids as string[])].sort()).toEqual([DEV_1, DEV_2].sort());
      expect(action).toBe('reboot');
      expect(payload).toBeUndefined();
      expect(options).toEqual({ bitLockerChoice: 'none' });
    });

    it('an all-macOS selection gets no box', async () => {
      await renderFleet([macRaw(DEV_1, 'mac-alpha'), macRaw(DEV_2, 'mac-beta')]);
      fireEvent.click(screen.getByTestId('bulk-reboot'));
      await screen.findByTestId('confirm-bulk-command');
      expect(box()).toBeNull();
    });

    it('after a ticked bulk confirm, the next bulk reboot starts unticked and sends no choice', async () => {
      const { sendBulkCommand } = await import('../../services/deviceActions');
      vi.mocked(sendBulkCommand).mockResolvedValue({ commands: [{}], failed: [], skipped: [] } as never);
      await renderFleet([rawDevice(DEV_1, 'host-alpha')]);

      fireEvent.click(screen.getByTestId('bulk-reboot'));
      await screen.findByTestId('confirm-bulk-command');
      fireEvent.click(box()!);
      fireEvent.click(screen.getByTestId('confirm-bulk-command'));
      await waitFor(() => expect(vi.mocked(sendBulkCommand)).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(screen.queryByTestId('confirm-bulk-command')).toBeNull());

      fireEvent.click(screen.getByTestId('bulk-reboot'));
      await screen.findByTestId('confirm-bulk-command');
      expect(box()!.checked).toBe(false);
      fireEvent.click(screen.getByTestId('confirm-bulk-command'));
      await waitFor(() => expect(vi.mocked(sendBulkCommand)).toHaveBeenCalledTimes(2));
      expect(vi.mocked(sendBulkCommand).mock.calls[1]).toEqual([[DEV_1], 'reboot']);
    });

    it('bulk Wake has no box', async () => {
      const { requestBulkWakeCommand } = await import('../../services/deviceActions');
      vi.mocked(requestBulkWakeCommand).mockResolvedValue(jsonResponse({ succeeded: [], failed: [] }));
      await renderFleet([{ ...rawDevice(DEV_1, 'host-alpha'), status: 'offline' }]);
      fireEvent.click(screen.getByTestId('bulk-wake'));
      await screen.findByTestId('confirm-bulk-command');
      expect(box()).toBeNull();
    });
  });
});
