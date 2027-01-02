import '@/lib/i18n';

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceSummary } from '@breeze/shared';

import DevicesPage, { PinnedDeviceList } from './DevicesPage';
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
  useAuthStore: (select: (state: { user: null }) => unknown) => select({ user: null }),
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

// Grid view is transient view state, so it lives in the hash (`view=grid`;
// absent means list) and survives a reload (#14316).
describe('DevicesPage — grid view kept in the hash (#14316)', () => {
  const gridButton = () => screen.getByRole('button', { name: 'Grid view' });
  const listButton = () => screen.getByRole('button', { name: 'List view' });

  it('opens on the grid when the hash says view=grid', async () => {
    history.replaceState(null, '', '/devices#filters=abc&view=grid');
    render(<DevicesPage />);
    await screen.findByTestId('device-list-v2-stub');
    await waitFor(() => expect(listView.props!.gridCard).toBeInstanceOf(Function));
    expect(gridButton()).toHaveAttribute('aria-pressed', 'true');
    expect(listButton()).toHaveAttribute('aria-pressed', 'false');
  });

  it('opens on the list without the key', async () => {
    history.replaceState(null, '', '/devices#filters=abc');
    render(<DevicesPage />);
    await screen.findByTestId('device-list-v2-stub');
    expect(listView.props!.gridCard).toBeUndefined();
    expect(listButton()).toHaveAttribute('aria-pressed', 'true');
  });

  it('the toggle writes the key and removes it, keeping the filter, page and dialog keys', async () => {
    history.replaceState(null, '', '/devices?x=1#filters=abc&page=3&orgId=o1');
    render(<DevicesPage />);
    await screen.findByTestId('device-list-v2-stub');
    fireEvent.click(gridButton());
    await waitFor(() => expect(listView.props!.gridCard).toBeInstanceOf(Function));
    expect(window.location.hash).toBe('#filters=abc&page=3&orgId=o1&view=grid');
    expect(window.location.search).toBe('?x=1');

    fireEvent.click(listButton());
    await waitFor(() => expect(listView.props!.gridCard).toBeUndefined());
    expect(window.location.hash).toBe('#filters=abc&page=3&orgId=o1');
  });

  it('removing the only key leaves no bare hash', async () => {
    history.replaceState(null, '', '/devices#view=grid');
    render(<DevicesPage />);
    await screen.findByTestId('device-list-v2-stub');
    await waitFor(() => expect(gridButton()).toHaveAttribute('aria-pressed', 'true'));
    fireEvent.click(listButton());
    await waitFor(() => expect(listView.props!.gridCard).toBeUndefined());
    expect(window.location.hash).toBe('');
    expect(window.location.href.endsWith('/devices')).toBe(true);
  });

  it('follows a same-page hash change', async () => {
    render(<DevicesPage />);
    await screen.findByTestId('device-list-v2-stub');
    expect(listView.props!.gridCard).toBeUndefined();
    act(() => {
      window.location.hash = '#page=2&view=grid';
    });
    await waitFor(() => expect(listView.props!.gridCard).toBeInstanceOf(Function));
    act(() => {
      window.location.hash = '#page=2';
    });
    await waitFor(() => expect(listView.props!.gridCard).toBeUndefined());
  });

  it('a pinned list has no toggle and ignores the key', async () => {
    history.replaceState(null, '', '/organizations/org-1#devices&view=grid');
    render(<PinnedDeviceList orgId="org-1" orgName="Org One" list={{ testId: 'org-devices' }} />);
    await screen.findByTestId('device-list-v2-stub');
    expect(listView.props!.gridCard).toBeUndefined();
    expect(screen.queryByRole('button', { name: 'Grid view' })).toBeNull();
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
