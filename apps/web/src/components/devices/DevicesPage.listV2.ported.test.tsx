import '@/lib/i18n';

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEVICE_BULK_ACTIONS, type DeviceSummary } from '@breeze/shared';

import DevicesPage from './DevicesPage';
import { fetchWithAuth } from '../../stores/auth';
import { fetchAllDevices, fetchAllNetworkDevices, fetchAllManualAssets } from '../../lib/devicesFetch';
import { useFeaturesStore } from '../../stores/featuresStore';
import type { DeviceListViewProps } from './list/DeviceListView';
import { sendBulkCommand } from '../../services/deviceActions';
import * as deviceActions from '../../services/deviceActions';
import { navigateTo } from '@/lib/navigation';
import { handleSessionExpired } from '../../stores/auth';
import { decodeFilterFromHash } from './filterUrl';
import { showToast } from '../shared/Toast';

// The device_list_v2 switch on the Devices page (#13852 W2c): with the preview
// off the page is exactly the old list; with it on the page mounts the new
// list and makes none of the old list's fleet-wide reads.

// Feature flags are evaluated at module load, so expose a mutable holder we can
// flip per-test. Default the network arm ON here since most #1322 cases below
// exercise the network behaviour; the dedicated flag-off case sets it false.
const flagState = vi.hoisted(() => ({
  ENABLE_NETWORK_DEVICES_IN_LIST: true,
  ENABLE_ENDPOINT_AV_FEATURES: false,
  ENABLE_ENDPOINT_MESSAGING: true,
}));
vi.mock('@/lib/featureFlags', () => flagState);

// ---------------------------------------------------------------------------
// Mocks — keep DevicesPage's own logic (including the real useAdvancedFilterIds
// hook) live; stub network, side-effectful children, and the filter-URL state.
// ---------------------------------------------------------------------------

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  handleSessionExpired: vi.fn(),
  useAuthStore: (select: (state: { user: null }) => unknown) => select({ user: null }),
}));

// #7217 — "Install agent…" is offered only to a role that can mint enrollment
// keys (organizations:write). Mutable so a case can drop the grant.
const permState = vi.hoisted(() => ({ grants: new Set<string>(['organizations:write', 'devices:write', 'scripts:execute']) }));
vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({
    permissions: [],
    can: (resource: string, action: string) => permState.grants.has(`${resource}:${action}`),
  }),
}));

vi.mock('../../lib/devicesFetch', () => ({
  fetchAllDevices: vi.fn(),
  fetchAllNetworkDevices: vi.fn(),
  // Manual arm (#4622 W04) — carries no feature flag, so it's fetched on
  // every render; defaults to empty so existing agent/network assertions are
  // unaffected.
  fetchAllManualAssets: vi.fn(),
}));

const stream = vi.hoisted(() => ({ onEvent: (_event: { type: string; payload: Record<string, unknown> }): void => {} }));
vi.mock('../../hooks/useEventStream', () => ({
  useEventStream: ({ onEvent }: { onEvent: typeof stream.onEvent }) => {
    stream.onEvent = onEvent;
    return { subscribe: vi.fn() };
  },
}));

vi.mock('../../services/deviceActions', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../services/deviceActions')>(),
  sendDeviceCommand: vi.fn(),
  sendBulkCommand: vi.fn(),
  executeScript: vi.fn(),
  enterMaintenanceMode: vi.fn(),
  exitMaintenanceMode: vi.fn(),
  bulkEnterMaintenanceMode: vi.fn(),
  decommissionDevice: vi.fn(),
  bulkDecommissionDevices: vi.fn(),
  sendWakeCommand: vi.fn(),
  requestBulkWakeCommand: vi.fn(),
  summarizeBulkCommandFailures: vi.fn(() => ''),
  watchWakeOutcome: vi.fn(),
  WakeCommandError: class WakeCommandError extends Error { code = 'x'; },
  wakeFriendlyErrorMessage: vi.fn(() => null),
  linkDevicesMultiboot: vi.fn(),
  linkDevicesVmHost: vi.fn(),
  // #3987: RemoveDeviceDialog fetches the env-driven drain window on open.
  fetchRemovalConfig: vi.fn(async () => ({ uninstallDrainWindowHours: 72 })),
  // #2787 bulk lifecycle.
  bulkRestoreDevices: vi.fn(),
  startBulkPurge: vi.fn(),
  fetchPurgeRun: vi.fn(),
  PURGE_POLL_INTERVAL_MS: 2000,
  BulkPurgeRejectedError: class BulkPurgeRejectedError extends Error {
    rejected: unknown[] = [];
  },
}));

vi.mock('@/lib/navigation', () => ({
  navigateTo: vi.fn(),
}));

// #9036: "View all organizations" on an empty org switches scope through the
// shared org-switch path.
vi.mock('@/lib/orgSwitch', () => ({
  applyOrgSwitch: vi.fn(async () => {}),
}));

vi.mock('../shared/Toast', () => ({
  showToast: vi.fn(),
}));

// Selector-AWARE on purpose: useOrgScope (which now gates the list fetch, #4147)
// subscribes per-field via `useOrgStore(s => s.currentOrgId)`. A mock that
// ignored the selector handed each of those calls the whole state object — every
// field read back truthy, so the scope derived "resolved" by accident and any
// future gating change would have gone unnoticed here.
//
// The default scope is the EXPLICIT All-organizations one: it is resolved (so
// these tests, which are about the list itself, still fetch on mount) while
// keeping `organizations` empty and `currentOrgId` null exactly as before — the
// run-script confirm dialog names orgs from that same list. The unresolved
// first-load-after-login race has its own suite in DevicesPage.orgScope.test.tsx.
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

// The advanced filter is seeded from the URL hash; stub it to an active filter
// so the page mounts with `advancedFilter` set (v2 chip bar enabled).
const activeFilter = {
  operator: 'AND' as const,
  conditions: [{ field: 'status', operator: 'equals' as const, value: 'online' }],
};
vi.mock('./filterUrl', () => ({
  decodeFilterFromHash: vi.fn(() => activeFilter),
  writeFilterToHash: vi.fn(),
  isFiltersV2Enabled: vi.fn(() => true),
}));

// Presentational/heavy children — not under test.
// ScriptPickerModal is stubbed to expose the real modal's select→close
// sequence: it calls onSelect(...) and then onClose() (mirroring
// ScriptPickerModal.handleSelect for a parameterless script). This is the
// exact ordering that regressed multi-select run-script — onClose wiped the
// target devices before the confirm dialog executed.
vi.mock('./ScriptPickerModal', () => ({
  default: ({
    isOpen,
    onSelect,
    onClose,
  }: {
    isOpen: boolean;
    onSelect: (script: { id: string; name: string }, runAs: string, parameters?: unknown) => void;
    onClose: () => void;
  }) =>
    isOpen ? (
      <button
        type="button"
        data-testid="pick-script"
        onClick={() => {
          onSelect({ id: 'script-1', name: 'Test Script' }, 'system', undefined);
          onClose();
        }}
      >
        pick
      </button>
    ) : null,
}));
vi.mock('./AddDeviceModal', () => ({
  default: ({ isOpen }: { isOpen: boolean }) => (isOpen ? <div data-testid="add-device-modal-stub" /> : null),
}));
vi.mock('./AddNetworkAssetModal', () => ({ default: () => null }));
vi.mock('./DeviceFilterToolbar', () => ({
  DeviceFilterToolbar: ({ deviceClass }: { deviceClass?: string }) => (
    <div data-testid="device-filter-toolbar-stub" data-device-class={deviceClass ?? ''} />
  ),
}));
vi.mock('../shared/ProgressBar', () => ({ default: () => null }));

// DeviceCard stub: re-emits the kebab actions the real card emits, so the GRID
// path through handleDeviceAction is covered in preview mode too.
vi.mock('./DeviceCard', () => ({
  default: ({ device, onAction, onClick }: { device: { id: string; hostname: string }; onAction?: (action: string, device: unknown) => void; onClick?: (device: unknown) => void }) => (
    <div data-testid={`device-card-${device.id}`}>
      {device.hostname}
      {['reboot', 'decommission', 'run-script', 'edit-details', 'restore', 'permanent-delete', 'maintenance'].map((action) => (
        <button
          key={action}
          type="button"
          aria-label={`card ${action}`}
          data-testid={`card-${action}-${device.id}`}
          onClick={() => onAction?.(action, device)}
        />
      ))}
      <button type="button" aria-label="card open" data-testid={`card-open-${device.id}`} onClick={() => onClick?.(device)} />
    </div>
  ),
}));

// The new list is covered by its own suite; this stand-in records what the page hands it.
const listView = vi.hoisted(() => ({ props: null as null | DeviceListViewProps, rows: [] as unknown[] }));
vi.mock('./list/DeviceListView', () => ({
  DeviceListView: (props: DeviceListViewProps) => {
    listView.props = props;
    return (
      <div
        data-testid="device-list-v2-stub"
        data-refresh-key={String(props.refreshKey ?? 0)}
        data-context={JSON.stringify(props.context)}
        data-handlers={Object.keys(props.handlers).sort().join(',')}
      >
        <div data-testid="stub-toolbar-end">{props.toolbarEnd}</div>
        <div data-testid="stub-empty-state">{props.emptyState}</div>
        {/* Grid view: the page draws each row of the page it was handed as a card. */}
        {props.gridCard ? (listView.rows as Parameters<NonNullable<typeof props.gridCard>>[0][]).map((row) => props.gridCard!(row)) : null}
      </div>
    );
  },
}));

function jsonResponse(payload: unknown, status = 200) {
  return { ok: status < 400, status, json: async () => payload } as unknown as Response;
}

const DEV_1 = '11111111-1111-4111-8111-111111111111';
const DEV_2 = '22222222-2222-4222-8222-222222222222';
const DEV_3 = '33333333-3333-4333-8333-333333333333';
const NET_1 = '44444444-4444-4444-8444-444444444444';

function summary(id: string, hostname: string, over: Partial<DeviceSummary> = {}): DeviceSummary {
  return {
    rowId: `agent:${id}`, id, class: 'agent', orgId: 'org-1', orgName: 'Org One', siteId: 'site-1', siteName: 'Main',
    agentId: 'a1', hostname, displayName: null, status: 'online', os: 'windows', osVersion: '11', osBuild: null,
    architecture: null, deviceRole: 'workstation', isHeadless: null, pendingReboot: null, cpuPercent: null,
    ramPercent: null, batteryStatus: null, cpuModel: null, cpuCores: null, ramTotalMb: null, diskTotalGb: null,
    serialNumber: null, productSku: null, hardwareModel: null, lastSeenAt: null, enrolledAt: null,
    agentVersion: null, watchdogVersion: null, helperVersion: null, agentServerUrl: null, wanIp: null, lanIp: null,
    tags: [], lastUser: null, uptimeSeconds: null, desktopAccess: null, activeVpns: null, reliabilityScore: null,
    hardwareHealth: null, linkGroupId: null, linkGroupRole: null,
    ...over,
  } as DeviceSummary;
}

const alpha = (over: Partial<DeviceSummary> = {}) => summary(DEV_1, 'host-alpha', over);
const beta = (over: Partial<DeviceSummary> = {}) => summary(DEV_2, 'host-beta', over);
const gamma = (over: Partial<DeviceSummary> = {}) => summary(DEV_3, 'host-gamma', over);
const printer = () => summary(NET_1, 'Lobby Printer', { class: 'network', rowId: `network:${NET_1}` });
const fleet = () => [alpha(), beta(), gamma()];
/** online + offline + removed: both sides of the #2465 boundary at once. */
const boundaryFleet = () => [alpha(), beta({ status: 'offline' }), gamma({ status: 'decommissioned' })];

function setPreview(features: string[] = ['device_list_v2']) {
  useFeaturesStore.setState({ loaded: true, configOk: true, previewFeatures: features, load: async () => {} } as never);
}

/** Mount the page in preview mode and hand it `rows` the way the new list does. */
async function mount(rows: DeviceSummary[], opts: { compare?: boolean; grid?: boolean } = {}) {
  setPreview(opts.compare ? ['device_list_v2', 'device_compare'] : ['device_list_v2']);
  listView.rows = rows;
  render(<DevicesPage />);
  await screen.findByTestId('device-list-v2-stub');
  act(() => listView.props!.onRowsLoaded!(rows));
  if (opts.grid) {
    fireEvent.click(screen.getByRole('button', { name: 'Grid view' }));
    await waitFor(() => expect(listView.props!.gridCard).toBeInstanceOf(Function));
  }
}

/** A bulk action (or a single-row action: the new list sends one row) reaching the page handler. */
async function bulk(action: string, rows: DeviceSummary[]) {
  await act(async () => {
    await listView.props!.handlers[action as 'reboot']!(rows);
  });
}

const refreshKey = () => listView.props!.refreshKey ?? 0;
const toasts = () => vi.mocked(showToast).mock.calls.map(([toast]) => toast);
const messages = () => toasts().map((toast) => toast.message ?? '');
const urlsFetched = () => vi.mocked(fetchWithAuth).mock.calls.map(([url]) => String(url));

const executeScriptResult = (ids: string[], extra: Record<string, unknown> = {}) => ({
  requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  status: 'queued',
  targets: ids.map((requestedDeviceId, index) => ({
    requestedDeviceId, admission: 'admitted' as const, executionId: `execution-${index + 1}`, ...extra,
  })),
}) as never;

function restoreCalls(): string[] {
  return vi.mocked(fetchWithAuth).mock.calls
    .filter(([url, init]) => /^\/devices\/[^/]+\/restore$/.test(String(url)) && init?.method === 'POST')
    .map(([url]) => String(url).split('/')[2]!);
}

const deleteCalls = () =>
  vi.mocked(fetchWithAuth).mock.calls.filter(
    ([url, init]) => String(url).endsWith('/permanent') && (init as RequestInit | undefined)?.method === 'DELETE',
  );
function mockPermanentDelete(...responses: Response[]) {
  const base = vi.mocked(fetchWithAuth).getMockImplementation();
  const queue = [...responses];
  vi.mocked(fetchWithAuth).mockImplementation(async (url: string, init?: RequestInit) => {
    if (String(url).endsWith('/permanent') && init?.method === 'DELETE') {
      return queue.shift() ?? jsonResponse({ success: true });
    }
    return base!(url, init);
  });
}

/** Run `body` with only setTimeout faked, then flush the 5 s undo window. */
async function withUndoWindow(body: () => void | Promise<void>, ms = 5000) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await body();
    await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  } finally {
    vi.useRealTimers();
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  listView.props = null;
  listView.rows = [];
  window.localStorage.clear();
  history.replaceState(null, '', '/devices');
  vi.mocked(decodeFilterFromHash).mockReturnValue(null);
  vi.mocked(fetchAllDevices).mockResolvedValue({ data: [] } as never);
  vi.mocked(fetchAllNetworkDevices).mockResolvedValue({ data: [], total: 0, pagesWalked: 1 } as never);
  vi.mocked(fetchAllManualAssets).mockResolvedValue({ data: [], total: 0, pagesWalked: 1 } as never);
  vi.mocked(fetchWithAuth).mockImplementation(async (url: string) => {
    if (url === '/orgs') return jsonResponse({ data: [{ id: 'org-1', name: 'Org One' }] });
    return jsonResponse({ data: [] });
  });
});

afterEach(() => {
  cleanup();
});

// ---------------------------------------------------------------------------
// Run script
// ---------------------------------------------------------------------------
describe('preview port: run script keeps its target devices', () => {
  it('executes with the originally-selected device ids and names the real count in the scope confirm', async () => {
    vi.mocked(deviceActions.executeScript).mockResolvedValue(executeScriptResult([DEV_1, DEV_2, DEV_3]));
    await mount(fleet());
    await bulk('run-script', fleet());
    fireEvent.click(await screen.findByTestId('pick-script'));
    expect(await screen.findByText(/on 3 devices/i)).toBeTruthy();
    fireEvent.click(await screen.findByTestId('confirm-fleet-action'));

    await waitFor(() => expect(deviceActions.executeScript).toHaveBeenCalledTimes(1));
    const [scriptId, deviceIds] = vi.mocked(deviceActions.executeScript).mock.calls[0];
    expect(scriptId).toBe('script-1');
    expect([...(deviceIds as string[])].sort()).toEqual([DEV_1, DEV_2, DEV_3].sort());
  });

  it.each([
    ['queued_offline', /queued for .* — runs if the device reconnects before the run expires/i],
    ['queued_live', /queued for [^—]*$/i],
  ])('single-device run from a grid card with delivery %s toasts real copy', async (delivery, expected) => {
    vi.mocked(deviceActions.executeScript).mockResolvedValue(executeScriptResult([DEV_1], { delivery }));
    await mount([alpha()], { grid: true });
    fireEvent.click(await screen.findByTestId(`card-run-script-${DEV_1}`));
    fireEvent.click(await screen.findByTestId('pick-script'));
    const confirm = screen.queryByTestId('confirm-fleet-action');
    if (confirm) fireEvent.click(confirm);

    await waitFor(() => expect(deviceActions.executeScript).toHaveBeenCalledTimes(1));
    await waitFor(() => {
      const successes = toasts().filter((toast) => toast.type === 'success').map((toast) => toast.message ?? '');
      expect(successes.some((m) => expected.test(m))).toBe(true);
      expect(successes.some((m) => /Script Queued One/.test(m))).toBe(false);
    });
  });

  it('does not show a queued-success toast when a valid 201 rejects every target', async () => {
    vi.mocked(deviceActions.executeScript).mockResolvedValue({
      requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      status: 'rejected',
      targets: [
        { requestedDeviceId: DEV_1, admission: 'suppressed', reasonCode: 'maintenance_suppressed' },
        { requestedDeviceId: DEV_2, admission: 'denied', reasonCode: 'site_access_denied' },
        { requestedDeviceId: DEV_3, admission: 'excluded', reasonCode: 'device_decommissioned' },
      ],
    } as never);
    await mount(fleet());
    await bulk('run-script', fleet());
    fireEvent.click(await screen.findByTestId('pick-script'));
    fireEvent.click(await screen.findByTestId('confirm-fleet-action'));

    await waitFor(() => expect(deviceActions.executeScript).toHaveBeenCalledTimes(1));
    const types = toasts().map((toast) => toast.type);
    expect(types).toContain('error');
    expect(types).not.toContain('success');
  });

  it('toasts the translated partial-admission copy when some targets are refused', async () => {
    vi.mocked(deviceActions.executeScript).mockResolvedValue({
      requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      status: 'queued',
      targets: [
        { requestedDeviceId: DEV_1, admission: 'admitted', executionId: 'execution-1' },
        { requestedDeviceId: DEV_2, admission: 'admitted', executionId: 'execution-2' },
        { requestedDeviceId: DEV_3, admission: 'denied', reasonCode: 'site_access_denied' },
      ],
    } as never);
    await mount(fleet());
    await bulk('run-script', fleet());
    fireEvent.click(await screen.findByTestId('pick-script'));
    fireEvent.click(await screen.findByTestId('confirm-fleet-action'));

    await waitFor(() => expect(showToast).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'warning', message: expect.stringMatching(/^2 of 3 devices queued; 1 not admitted \(.+\)\.$/) }),
    ));
    const warning = toasts().find((toast) => toast.type === 'warning')!;
    expect(warning.message).not.toContain('site_access_denied');
  });

  it('narrows bulk Run Script past the removed device, keeping the offline one', async () => {
    vi.mocked(deviceActions.executeScript).mockResolvedValue(executeScriptResult([DEV_1, DEV_2]));
    await mount(boundaryFleet());
    await bulk('run-script', boundaryFleet());
    // The skip is disclosed BEFORE the user invests in choosing a script.
    fireEvent.click(await screen.findByTestId('confirm-decommissioned-skip'));
    fireEvent.click(await screen.findByTestId('pick-script'));
    fireEvent.click(await screen.findByTestId('confirm-fleet-action'));

    await waitFor(() => expect(deviceActions.executeScript).toHaveBeenCalledTimes(1));
    const [, deviceIds] = vi.mocked(deviceActions.executeScript).mock.calls[0];
    expect([...(deviceIds as string[])].sort()).toEqual([DEV_1, DEV_2].sort());
  });

  it('a run-script on a network row from the grid card is refused and the picker never opens', async () => {
    await mount([printer()], { grid: true });
    fireEvent.click(await screen.findByTestId(`card-run-script-${NET_1}`));
    await waitFor(() => expect(messages()).toContainEqual(expect.stringMatching(/applies to agent devices only/i)));
    expect(screen.queryByTestId('pick-script')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Maintenance
// ---------------------------------------------------------------------------
describe('preview port: maintenance', () => {
  async function submitMaintenanceDialog(reason = 'scheduled patching') {
    fireEvent.change(await screen.findByTestId('maintenance-reason'), { target: { value: reason } });
    fireEvent.click(screen.getByTestId('maintenance-submit'));
  }
  const withPrinter = () => [...fleet(), printer()];

  it('sends ONE bulk maintenance call carrying the 3 agent ids, never the network asset id', async () => {
    vi.mocked(deviceActions.bulkEnterMaintenanceMode).mockResolvedValue({
      succeeded: [DEV_1, DEV_2, DEV_3].map((deviceId) => ({ deviceId, action: 'enable', maintenanceUntil: 'x' })),
      failed: [],
    } as never);
    await mount(withPrinter());
    await bulk('maintenance-on', withPrinter());
    await submitMaintenanceDialog();

    await waitFor(() => expect(deviceActions.bulkEnterMaintenanceMode).toHaveBeenCalledTimes(1));
    expect(deviceActions.enterMaintenanceMode).not.toHaveBeenCalled();
    const body = vi.mocked(deviceActions.bulkEnterMaintenanceMode).mock.calls[0][0];
    expect(body.deviceIds).not.toContain(NET_1);
    expect([...body.deviceIds].sort()).toEqual([DEV_1, DEV_2, DEV_3].sort());
    expect(body.reason).toBe('scheduled patching');
    await waitFor(() => expect(messages().some((m) => /3 devices put into maintenance mode/i.test(m))).toBe(true));
    expect(messages().some((m) => /network device.*skipped/i.test(m))).toBe(true);
  });

  it('renders the partial-failure summary from the response failed[] (a 200 is not a success)', async () => {
    vi.mocked(deviceActions.bulkEnterMaintenanceMode).mockResolvedValue({
      succeeded: [DEV_2, DEV_3].map((deviceId) => ({ deviceId, action: 'enable', maintenanceUntil: 'x' })),
      failed: [{ deviceId: DEV_1, code: 'STATE_CONFLICT', message: 'nope' }],
    } as never);
    await mount(fleet());
    await bulk('maintenance-on', fleet());
    await submitMaintenanceDialog();

    await waitFor(() => expect(deviceActions.bulkEnterMaintenanceMode).toHaveBeenCalledTimes(1));
    const summaryToast = toasts().find((toast) => /2 device.*maintenance mode.*1 failed/i.test(toast.message ?? ''));
    expect(summaryToast).toBeDefined();
    expect(summaryToast!.type).toBe('error');
  });

  it('reports an ALL-FAILED 200 as a failure, never as success', async () => {
    vi.mocked(deviceActions.bulkEnterMaintenanceMode).mockResolvedValue({
      succeeded: [],
      failed: [DEV_1, DEV_2, DEV_3].map((deviceId) => ({ deviceId, code: 'DECOMMISSIONED', message: 'Cannot change maintenance mode for a decommissioned device.' })),
    } as never);
    await mount(fleet());
    await bulk('maintenance-on', fleet());
    await submitMaintenanceDialog();

    await waitFor(() => expect(deviceActions.bulkEnterMaintenanceMode).toHaveBeenCalledTimes(1));
    const allFailed = toasts().find((toast) => /failed to update maintenance mode for all 3/i.test(toast.message ?? ''));
    expect(allFailed?.type).toBe('error');
    expect(toasts().some((toast) => toast.type === 'success' && /maintenance mode/i.test(toast.message ?? ''))).toBe(false);
  });

  it('leaves a removed device out of Start maintenance and says so first', async () => {
    vi.mocked(deviceActions.bulkEnterMaintenanceMode).mockResolvedValue({
      succeeded: [DEV_1, DEV_2].map((deviceId) => ({ deviceId, action: 'enable', maintenanceUntil: 'x' })),
      failed: [],
    } as never);
    await mount(boundaryFleet());
    await bulk('maintenance-on', boundaryFleet());
    fireEvent.click(await screen.findByTestId('confirm-decommissioned-skip'));
    await submitMaintenanceDialog();

    await waitFor(() => expect(deviceActions.bulkEnterMaintenanceMode).toHaveBeenCalledTimes(1));
    expect([...vi.mocked(deviceActions.bulkEnterMaintenanceMode).mock.calls[0][0].deviceIds].sort()).toEqual([DEV_1, DEV_2].sort());
  });

  it('flags every offline device into maintenance without a skip question', async () => {
    vi.mocked(deviceActions.bulkEnterMaintenanceMode).mockResolvedValue({
      succeeded: [DEV_1, DEV_2].map((deviceId) => ({ deviceId, action: 'enable', maintenanceUntil: 'x' })),
      failed: [],
    } as never);
    const offline = [alpha({ status: 'offline' }), beta({ status: 'offline' })];
    await mount(offline);
    await bulk('maintenance-on', offline);
    expect(screen.queryByTestId('confirm-decommissioned-skip')).toBeNull();
    await submitMaintenanceDialog();

    await waitFor(() => expect(deviceActions.bulkEnterMaintenanceMode).toHaveBeenCalledTimes(1));
    expect([...vi.mocked(deviceActions.bulkEnterMaintenanceMode).mock.calls[0][0].deviceIds].sort()).toEqual([DEV_1, DEV_2].sort());
  });

  it('a network-only selection never reaches an agent-only action and says why', async () => {
    await mount([printer()]);
    await bulk('decommission', [printer()]);
    await waitFor(() => expect(messages().some((m) => /applies to agent devices only/i.test(m))).toBe(true));
    expect(screen.queryByTestId('confirm-bulk-remove')).toBeNull();
    expect(deviceActions.bulkEnterMaintenanceMode).not.toHaveBeenCalled();
    expect(deviceActions.bulkDecommissionDevices).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Link groups
// ---------------------------------------------------------------------------
describe('preview port: vm_host and multiboot link chains', () => {
  const linkPatchCalls = () => vi.mocked(fetchWithAuth).mock.calls.filter(
    ([url, init]) => String(url).startsWith('/devices/link-groups/') && init?.method === 'PATCH',
  );

  it("handles 'link-vm-host': opens the host picker, confirms, calls the service with host + ids, reads the list again", async () => {
    vi.mocked(deviceActions.linkDevicesVmHost).mockResolvedValue({ id: 'grp-vm' } as never);
    await mount(fleet());
    await bulk('link-vm-host', fleet());
    await screen.findByTestId('vm-host-modal');
    expect(screen.getByTestId('vm-host-confirm')).toBeDisabled();
    fireEvent.click(screen.getByTestId(`vm-host-option-${DEV_1}`).querySelector('input')!);

    const keyBefore = refreshKey();
    fireEvent.click(screen.getByTestId('vm-host-confirm'));
    await waitFor(() => expect(deviceActions.linkDevicesVmHost).toHaveBeenCalledWith(DEV_1, [DEV_1, DEV_2, DEV_3]));
    await waitFor(() => expect(screen.queryByTestId('vm-host-modal')).toBeNull());
    expect(refreshKey()).toBeGreaterThan(keyBefore);
    expect(fetchAllDevices).not.toHaveBeenCalled();
  });

  it('surfaces a service failure as an error toast and keeps the modal open for retry', async () => {
    vi.mocked(deviceActions.linkDevicesVmHost).mockRejectedValue(new Error('All linked devices must belong to the same organization'));
    await mount(fleet());
    await bulk('link-vm-host', fleet());
    await screen.findByTestId('vm-host-modal');
    fireEvent.click(screen.getByTestId(`vm-host-option-${DEV_2}`).querySelector('input')!);
    fireEvent.click(screen.getByTestId('vm-host-confirm'));

    await waitFor(() => expect(showToast).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'error', message: expect.stringContaining('same organization') }),
    ));
    expect(screen.getByTestId('vm-host-modal')).toBeInTheDocument();
  });

  it('link-vm-host with an existing host + unlinked VMs PATCHes addDeviceIds and opens no host picker', async () => {
    const rows = [alpha({ linkGroupId: 'g-vm', linkGroupRole: 'host' }), beta(), gamma()];
    await mount(rows);
    const keyBefore = refreshKey();
    await bulk('link-vm-host', rows);

    await waitFor(() => expect(linkPatchCalls()).toHaveLength(1));
    const [url, init] = linkPatchCalls()[0]!;
    expect(url).toBe('/devices/link-groups/g-vm');
    expect(JSON.parse(String(init!.body))).toEqual({ addDeviceIds: [DEV_2, DEV_3] });
    expect(deviceActions.linkDevicesVmHost).not.toHaveBeenCalled();
    expect(screen.queryByTestId('vm-host-modal')).toBeNull();
    // The new guest nests under its host: the list reads again.
    await waitFor(() => expect(refreshKey()).toBeGreaterThan(keyBefore));
  });

  it('link-multiboot with an existing profile + an unlinked device PATCHes addDeviceIds', async () => {
    const rows = [alpha({ linkGroupId: 'g-mb' }), beta({ linkGroupId: 'g-mb' }), gamma()];
    await mount(rows);
    await bulk('link-multiboot', rows);

    await waitFor(() => expect(linkPatchCalls()).toHaveLength(1));
    const [url, init] = linkPatchCalls()[0]!;
    expect(url).toBe('/devices/link-groups/g-mb');
    expect(JSON.parse(String(init!.body))).toEqual({ addDeviceIds: [DEV_3] });
    expect(deviceActions.linkDevicesMultiboot).not.toHaveBeenCalled();
  });

  it('link-multiboot on a fresh selection still creates the group', async () => {
    vi.mocked(deviceActions.linkDevicesMultiboot).mockResolvedValue({ id: 'g-new' } as never);
    await mount(fleet());
    await bulk('link-multiboot', fleet());
    await waitFor(() => expect(deviceActions.linkDevicesMultiboot).toHaveBeenCalledWith([DEV_1, DEV_2, DEV_3]));
    expect(linkPatchCalls()).toHaveLength(0);
  });

  it('a selection spanning two groups errors by device NAME and sends nothing', async () => {
    const rows = [alpha({ linkGroupId: 'g-1', linkGroupRole: 'host' }), beta({ linkGroupId: 'g-2', linkGroupRole: 'host' }), gamma()];
    await mount(rows);
    await bulk('link-vm-host', rows);

    await waitFor(() => expect(showToast).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'error', message: expect.stringMatching(/host-alpha.*host-beta/) }),
    ));
    expect(toasts().at(-1)!.message).not.toContain(DEV_1);
    expect(linkPatchCalls()).toHaveLength(0);
    expect(deviceActions.linkDevicesVmHost).not.toHaveBeenCalled();
    expect(screen.queryByTestId('vm-host-modal')).toBeNull();
  });

  it('link-vm-host onto a multiboot group is refused with the multi-boot message, by name', async () => {
    const rows = [alpha({ linkGroupId: 'g-mb', linkGroupRole: null }), beta(), gamma()];
    await mount(rows);
    await bulk('link-vm-host', rows);
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'error', message: expect.stringMatching(/multi-boot profiles: host-alpha/) }),
    ));
    expect(linkPatchCalls()).toHaveLength(0);
  });

  it('link-multiboot over devices all in the group already says there is nothing to add', async () => {
    const rows = [alpha({ linkGroupId: 'g-mb' }), beta({ linkGroupId: 'g-mb' }), gamma({ linkGroupId: 'g-mb' })];
    await mount(rows);
    await bulk('link-multiboot', rows);
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'error', message: expect.stringContaining('already in this link group') }),
    ));
    expect(linkPatchCalls()).toHaveLength(0);
    expect(deviceActions.linkDevicesMultiboot).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Deploy hand-off and Compare
// ---------------------------------------------------------------------------
describe('preview port: deploy software and compare navigate with the selection', () => {
  it('deploy-software navigates to /software#deploy=<ids> with the selected agent devices', async () => {
    await mount(fleet());
    await bulk('deploy-software', fleet());
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith(`/software#deploy=${[DEV_1, DEV_2, DEV_3].join(',')}`));
  });

  it("handles 'compare': navigates to /devices/compare#ids= without any agent call", async () => {
    await mount(fleet(), { compare: true });
    await bulk('compare', fleet());
    expect(navigateTo).toHaveBeenCalledWith(`/devices/compare#ids=${DEV_1},${DEV_2},${DEV_3}`);
    expect(sendBulkCommand).not.toHaveBeenCalled();
  });

  it('drops network rows from the compare link (their ids are asset ids) and warns', async () => {
    const rows = [...fleet(), printer()];
    await mount(rows, { compare: true });
    await bulk('compare', rows);
    const url = vi.mocked(navigateTo).mock.calls.at(-1)?.[0] as string;
    expect(url).toBe(`/devices/compare#ids=${DEV_1},${DEV_2},${DEV_3}`);
    expect(url).not.toContain(NET_1);
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning' }));
  });

  it('refuses to navigate when fewer than 2 agent devices survive the network filter', async () => {
    const rows = [alpha(), printer()];
    await mount(rows, { compare: true });
    await bulk('compare', rows);
    expect(navigateTo).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: expect.stringContaining('at least 2') }));
  });
});

// ---------------------------------------------------------------------------
// Bulk agent commands: decommissioned gate, confirm, toasts
// ---------------------------------------------------------------------------
describe('preview port: bulk agent commands gated on removed only (#2465) and confirmed (#9032)', () => {
  const ok = () => vi.mocked(sendBulkCommand).mockResolvedValue({ commands: [{}, {}], failed: [], skipped: [] } as never);

  it('skips ONLY the removed device and still reboots the offline one', async () => {
    ok();
    await mount(boundaryFleet());
    await bulk('reboot', boundaryFleet());

    expect(await screen.findByTestId('confirm-decommissioned-skip')).toBeTruthy();
    expect(sendBulkCommand).not.toHaveBeenCalled();
    expect(screen.getByText(/1 of 3 selected devices are removed and will be skipped.*Continue with the remaining 2 devices\?/i)).toBeTruthy();

    fireEvent.click(screen.getByTestId('confirm-decommissioned-skip'));
    expect(sendBulkCommand).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByTestId('confirm-bulk-command'));

    await waitFor(() => expect(sendBulkCommand).toHaveBeenCalledTimes(1));
    const [deviceIds, action] = vi.mocked(sendBulkCommand).mock.calls[0];
    expect(action).toBe('reboot');
    expect([...(deviceIds as string[])].sort()).toEqual([DEV_1, DEV_2].sort());
    expect(deviceIds).not.toContain(DEV_3);
  });

  it('does NOT skip-confirm when the selection is merely online + offline', async () => {
    ok();
    const rows = [alpha(), beta({ status: 'offline' })];
    await mount(rows);
    await bulk('reboot', rows);
    fireEvent.click(await screen.findByTestId('confirm-bulk-command'));
    await waitFor(() => expect(sendBulkCommand).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('confirm-decommissioned-skip')).toBeNull();
    expect([...(vi.mocked(sendBulkCommand).mock.calls[0][0] as string[])].sort()).toEqual([DEV_1, DEV_2].sort());
  });

  it('sends nothing when the user cancels the skip confirm', async () => {
    await mount(boundaryFleet());
    await bulk('reboot', boundaryFleet());
    await screen.findByTestId('confirm-decommissioned-skip');
    fireEvent.click(screen.getByRole('button', { name: /cancel/i }));
    await waitFor(() => expect(screen.queryByTestId('confirm-decommissioned-skip')).toBeNull());
    expect(sendBulkCommand).not.toHaveBeenCalled();
  });

  it('refuses outright when EVERY selected device is removed', async () => {
    const rows = [alpha({ status: 'decommissioned' }), beta({ status: 'decommissioned' })];
    await mount(rows);
    await bulk('reboot', rows);
    await waitFor(() => expect(messages().some((m) => /all 2 selected devices are already removed/i.test(m))).toBe(true));
    expect(screen.queryByTestId('confirm-decommissioned-skip')).toBeNull();
    expect(sendBulkCommand).not.toHaveBeenCalled();
  });

  it('drops the network row AND the removed agent, keeping online + offline', async () => {
    ok();
    const rows = [...boundaryFleet(), printer()];
    await mount(rows);
    await bulk('reboot', rows);

    expect(messages().some((m) => /network device.*skipped/i.test(m))).toBe(true);
    expect(await screen.findByTestId('confirm-decommissioned-skip')).toBeTruthy();
    // The denominator is the AGENT selection (3), not the raw 4.
    expect(screen.getByText(/1 of 3 selected devices are removed/i)).toBeTruthy();
    fireEvent.click(screen.getByTestId('confirm-decommissioned-skip'));
    expect(sendBulkCommand).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByTestId('confirm-bulk-command'));

    await waitFor(() => expect(sendBulkCommand).toHaveBeenCalledTimes(1));
    const [deviceIds] = vi.mocked(sendBulkCommand).mock.calls[0];
    expect([...(deviceIds as string[])].sort()).toEqual([DEV_1, DEV_2].sort());
    expect(deviceIds).not.toContain(NET_1);
  });

  it('a single row from the new list reboots only after the confirm, which names it, with that one id', async () => {
    vi.mocked(deviceActions.sendDeviceCommand).mockResolvedValue({ delivery: 'delivered' } as never);
    await mount(fleet());
    await bulk('reboot', [alpha({ displayName: 'Reception PC' })]);
    const confirm = await screen.findByTestId('confirm-device-action');
    expect(screen.getByRole('dialog')).toHaveTextContent('Are you sure you want to reboot Reception PC (host-alpha)?');
    expect(deviceActions.sendDeviceCommand).not.toHaveBeenCalled();
    fireEvent.click(confirm);
    await waitFor(() => expect(deviceActions.sendDeviceCommand).toHaveBeenCalledWith(DEV_1, 'reboot'));
    await waitFor(() => expect(toasts()).toEqual([{ type: 'success', message: 'Reboot: command sent to Reception PC (host-alpha)' }]));
  });

  it('bulk toast names the sent and the waiting devices apart, each once', async () => {
    vi.mocked(sendBulkCommand).mockResolvedValue({ commands: [{}, {}, {}], failed: [], skipped: [], queuedOffline: [DEV_2, DEV_3] } as never);
    await mount(fleet());
    await bulk('reboot', fleet());
    fireEvent.click(await screen.findByTestId('confirm-bulk-command'));
    await waitFor(() => expect(toasts()).toEqual([{
      type: 'success',
      message: 'Reboot sent to 1 device. Reboot queued for 2 devices. It runs on each when that device checks in.',
    }]));
  });

  describe('what the bulk toast says of devices that wait', () => {
    const failure = (deviceId: string) => ({ deviceId, code: 'INSERT_FAILED', message: 'x' });
    /** Runs the action on the rows, with the server's answer, and gives the toast. */
    const toastOf = async (action: string, rows: DeviceSummary[], waiting: string[], failed: string[] = []) => {
      vi.mocked(sendBulkCommand).mockResolvedValue({
        commands: Array.from({ length: rows.length - failed.length }, () => ({})), failed: failed.map(failure), skipped: [], queuedOffline: waiting,
      } as never);
      await mount(rows);
      await bulk(action, rows);
      fireEvent.click(await screen.findByTestId('confirm-bulk-command'));
      await waitFor(() => expect(toasts()).toHaveLength(1));
      return toasts()[0];
    };
    /** The same for one row: its own question, and the answer for one device. */
    const toastOfOne = async (row: DeviceSummary) => {
      vi.mocked(deviceActions.sendDeviceCommand).mockResolvedValue({ delivery: 'queued_offline', deliverBy: null } as never);
      await mount([row]);
      await bulk('reboot', [row]);
      fireEvent.click(await screen.findByTestId('confirm-device-action'));
      await waitFor(() => expect(toasts()).toHaveLength(1));
      return toasts()[0];
    };
    const away = { status: 'offline' } as const;
    const quarantined = { status: 'quarantined' } as Partial<DeviceSummary>;

    it('one device that waits: queued, not sent', async () => {
      expect(await toastOfOne(beta(away)))
        .toEqual({ type: 'success', message: 'Reboot queued for host-beta. Runs when the device is online' });
    });

    it('one quarantined device: it waits for the approval, and is not called offline', async () => {
      const toast = await toastOfOne(beta(quarantined));
      expect(toast).toEqual({ type: 'success', message: 'Reboot queued for host-beta. It runs only after somebody approves the device.' });
    });

    it('a device online, one offline and one quarantined: each in its own sentence', async () => {
      expect((await toastOf('reboot', [alpha(), beta(away), gamma(quarantined)], [DEV_2, DEV_3])).message).toBe(
        'Reboot sent to 1 device. Reboot queued for 1 device. It runs when the device checks in. '
        + 'Reboot queued for 1 quarantined device. It runs only after somebody approves the device.',
      );
    });

    it('says the same of another command that waits', async () => {
      expect((await toastOf('shutdown', [alpha(), beta(away)], [DEV_2])).message)
        .toBe('Shut down sent to 1 device. Shut down queued for 1 device. It runs when the device checks in.');
    });

    it('names failures beside waiting devices, without "sent to 0 devices"', async () => {
      const toast = await toastOf('reboot', [beta(away), gamma(away)], [DEV_2], [DEV_3]);
      expect(toast.type).toBe('error');
      expect(toast.message).toMatch(/^Reboot queued for 1 device\. It runs when the device checks in\. 1 failed: /);
    });

    it('counts only the devices it was sent to now when others failed or wait', async () => {
      const toast = await toastOf('reboot', [alpha(), beta(away), gamma(away)], [DEV_2], [DEV_3]);
      expect(toast.type).toBe('error');
      expect(toast.message).toMatch(/^Reboot sent to 1 device; 1 failed: .*\. Reboot queued for 1 device\. It runs when the device checks in\.$/);
    });
  });

  it('bulk toast omits the queued clause when nothing was queued', async () => {
    vi.mocked(sendBulkCommand).mockResolvedValue({ commands: [{}, {}, {}], failed: [], skipped: [], queuedOffline: [] } as never);
    await mount(fleet());
    await bulk('reboot', fleet());
    fireEvent.click(await screen.findByTestId('confirm-bulk-command'));
    await waitFor(() => expect(sendBulkCommand).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(messages().some((m) => /Reboot/.test(m))).toBe(true));
    expect(messages().some((m) => /queued/i.test(m))).toBe(false);
  });

  it.each(['maintenance', 'updating', 'quarantined', 'pending'])('keeps a %s device in the batch: its command queues like any other', async (status) => {
    ok();
    const rows = [alpha(), beta({ status } as Partial<DeviceSummary>)];
    await mount(rows);
    await bulk('reboot', rows);
    fireEvent.click(await screen.findByTestId('confirm-bulk-command'));
    await waitFor(() => expect(sendBulkCommand).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('confirm-decommissioned-skip')).toBeNull();
    expect([...(vi.mocked(sendBulkCommand).mock.calls[0][0] as string[])].sort()).toEqual([DEV_1, DEV_2].sort());
  });

  describe('bulk command confirm', () => {
    const twoRows = () => [alpha(), beta({ status: 'offline' })];

    it('reboot asks first, names verb + online/queued split, and sends nothing until confirmed', async () => {
      ok();
      await mount(twoRows());
      await bulk('reboot', twoRows());
      const confirm = await screen.findByTestId('confirm-bulk-command');
      expect(sendBulkCommand).not.toHaveBeenCalled();
      const text = screen.getByRole('dialog').textContent ?? '';
      expect(text).toMatch(/Reboot/);
      expect(text).toMatch(/2 device/);
      expect(text).toMatch(/1 online now/);
      expect(text).toMatch(/1 queued for next check-in/);
      fireEvent.click(confirm);
      await waitFor(() => expect(sendBulkCommand).toHaveBeenCalledTimes(1));
    });

    it.each([
      ['reboot', 'Reboot'],
      ['wake', 'Wake'],
      ['maintenance-off', 'End maintenance'],
    ])('%s dialog names the verb and the org', async (action, verb) => {
      await mount(twoRows());
      await bulk(action, twoRows());
      await screen.findByTestId('confirm-bulk-command');
      const text = screen.getByRole('dialog').textContent ?? '';
      expect(text).toContain(verb);
      expect(text).toMatch(/in Org One|in org-1|in the selected organization/);
      if (action !== 'reboot') expect(text).not.toMatch(/online now/);
    });

    it('lists every org when the selection spans organizations', async () => {
      ok();
      const rows = [alpha({ orgId: 'org-a', orgName: 'Org A' }), beta({ orgId: 'org-b', orgName: 'Org B' })];
      await mount(rows);
      await bulk('reboot', rows);
      await screen.findByTestId('confirm-bulk-command');
      expect(screen.getByRole('dialog').textContent).toMatch(/across 2 organizations \(.*(Org A|org-a).*(Org B|org-b).*\)/);
      expect(sendBulkCommand).not.toHaveBeenCalled();
    });

    it('cancel sends nothing', async () => {
      await mount(twoRows());
      await bulk('reboot', twoRows());
      await screen.findByTestId('confirm-bulk-command');
      fireEvent.click(screen.getByRole('button', { name: /cancel/i }));
      await waitFor(() => expect(screen.queryByTestId('confirm-bulk-command')).toBeNull());
      expect(sendBulkCommand).not.toHaveBeenCalled();
    });

    it('wake asks first', async () => {
      vi.mocked(deviceActions.requestBulkWakeCommand).mockResolvedValue(jsonResponse({ succeeded: [], failed: [] }));
      await mount(twoRows());
      await bulk('wake', twoRows());
      const confirm = await screen.findByTestId('confirm-bulk-command');
      expect(deviceActions.requestBulkWakeCommand).not.toHaveBeenCalled();
      fireEvent.click(confirm);
      await waitFor(() => expect(deviceActions.requestBulkWakeCommand).toHaveBeenCalledTimes(1));
    });

    it('maintenance-off asks first, then ends maintenance for each device', async () => {
      await mount(twoRows());
      await bulk('maintenance-off', twoRows());
      const confirm = await screen.findByTestId('confirm-bulk-command');
      expect(deviceActions.exitMaintenanceMode).not.toHaveBeenCalled();
      fireEvent.click(confirm);
      await waitFor(() => expect(deviceActions.exitMaintenanceMode).toHaveBeenCalledTimes(2));
      expect(vi.mocked(deviceActions.exitMaintenanceMode).mock.calls.map(([id]) => id).sort()).toEqual([DEV_1, DEV_2].sort());
    });
  });

  it('bulk Wake skips only the removed device, then asks its own confirm', async () => {
    vi.mocked(deviceActions.requestBulkWakeCommand).mockResolvedValue(jsonResponse({ succeeded: [], failed: [] }));
    await mount(boundaryFleet());
    await bulk('wake', boundaryFleet());
    fireEvent.click(await screen.findByTestId('confirm-decommissioned-skip'));
    fireEvent.click(await screen.findByTestId('confirm-bulk-command'));
    await waitFor(() => expect(deviceActions.requestBulkWakeCommand).toHaveBeenCalledTimes(1));
    expect([...(vi.mocked(deviceActions.requestBulkWakeCommand).mock.calls[0][0] as string[])].sort()).toEqual([DEV_1, DEV_2].sort());
  });

  it('sends exactly one bulk command when the confirm button is double-clicked', async () => {
    vi.mocked(sendBulkCommand).mockResolvedValue({ commands: [{}], failed: [], skipped: [] } as never);
    await mount(boundaryFleet());
    await bulk('reboot', boundaryFleet());
    fireEvent.click(await screen.findByTestId('confirm-decommissioned-skip'));
    const confirm = await screen.findByTestId('confirm-bulk-command');
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    await waitFor(() => expect(sendBulkCommand).toHaveBeenCalledTimes(1));
    expect(sendBulkCommand).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// Remove (decommission)
// ---------------------------------------------------------------------------
describe('preview port: Remove and the agent question (#3987, #2465)', () => {
  it('bulk Remove skips the already-removed device and still removes the offline one', async () => {
    vi.mocked(deviceActions.bulkDecommissionDevices).mockResolvedValue({ succeeded: 2, failed: [] } as never);
    await mount(boundaryFleet());
    await bulk('decommission', boundaryFleet());
    expect(await screen.findByTestId('confirm-decommissioned-skip')).toBeTruthy();
    expect(deviceActions.bulkDecommissionDevices).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('confirm-decommissioned-skip'));
    fireEvent.click(await screen.findByTestId('confirm-bulk-remove'));

    await waitFor(() => expect(deviceActions.bulkDecommissionDevices).toHaveBeenCalledTimes(1));
    const submitted = vi.mocked(deviceActions.bulkDecommissionDevices).mock.calls[0][0] as Array<{ id: string }>;
    expect(submitted.map((d) => d.id).sort()).toEqual([DEV_1, DEV_2].sort());
  });

  it('bulk Remove refuses outright when EVERY selected device is already removed', async () => {
    const rows = [alpha({ status: 'decommissioned' }), beta({ status: 'decommissioned' })];
    await mount(rows);
    await bulk('decommission', rows);
    await waitFor(() => expect(messages().some((m) => /all 2 selected devices are already removed/i.test(m))).toBe(true));
    expect(screen.queryByTestId('confirm-decommissioned-skip')).toBeNull();
    expect(deviceActions.bulkDecommissionDevices).not.toHaveBeenCalled();
  });

  it('bulk Remove partial failure names both counts and the failed device', async () => {
    vi.mocked(deviceActions.bulkDecommissionDevices).mockResolvedValue({ succeeded: 1, failed: [{ id: DEV_2, hostname: 'host-beta' }] } as never);
    await mount([alpha(), beta()]);
    await bulk('decommission', [alpha(), beta()]);
    fireEvent.click(await screen.findByTestId('confirm-bulk-remove'));
    await waitFor(() => expect(deviceActions.bulkDecommissionDevices).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(messages()).toContain('1 device removed; 1 failed: host-beta'));
  });

  it('decommissions every offline device with no skip gate', async () => {
    vi.mocked(deviceActions.bulkDecommissionDevices).mockResolvedValue({ succeeded: 2, failed: [] } as never);
    const offline = [alpha({ status: 'offline' }), beta({ status: 'offline' })];
    await mount(offline);
    await bulk('decommission', offline);
    fireEvent.click(await screen.findByTestId('confirm-bulk-remove'));
    await waitFor(() => expect(deviceActions.bulkDecommissionDevices).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('confirm-decommissioned-skip')).toBeNull();
    const submitted = vi.mocked(deviceActions.bulkDecommissionDevices).mock.calls[0][0] as Array<{ id: string }>;
    expect(submitted.map((d) => d.id).sort()).toEqual([DEV_1, DEV_2].sort());
  });

  it('bulk Remove asks once and forwards the one choice to bulkDecommissionDevices', async () => {
    vi.mocked(deviceActions.bulkDecommissionDevices).mockResolvedValue({ succeeded: 2, failed: [] } as never);
    const rows = [alpha(), beta({ status: 'offline' })];
    await mount(rows);
    await bulk('decommission', rows);
    expect(await screen.findByText('Remove 2 devices?')).toBeTruthy();
    expect(screen.getByTestId('remove-dialog-summary').textContent).toBe('1 online, 1 not currently online.');
    expect(deviceActions.bulkDecommissionDevices).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('remove-choice-leave'));
    fireEvent.click(screen.getByTestId('confirm-bulk-remove'));
    await waitFor(() => expect(deviceActions.bulkDecommissionDevices).toHaveBeenCalledTimes(1));
    expect(vi.mocked(deviceActions.bulkDecommissionDevices).mock.calls[0][1]).toEqual({ uninstallAgent: false });
  });
});

// ---------------------------------------------------------------------------
// Grid card (single-device) actions, still reachable in preview via gridCard
// ---------------------------------------------------------------------------
describe('preview port: single-device command toast tells the truth about delivery (#2630), from the grid card', () => {
  async function rebootCardWithStatus(
    status: string,
    opts: { delivered?: boolean; deliverBy?: string | null; delivery?: 'delivered' | 'queued_offline' | 'queued_live' | 'cancelled'; cancelReason?: string } = {},
  ) {
    const delivered = opts.delivered ?? status === 'online';
    const deliverBy = delivered ? null : ('deliverBy' in opts ? opts.deliverBy! : '2026-09-08T00:00:00.000Z');
    vi.mocked(deviceActions.sendDeviceCommand).mockResolvedValue({
      id: 'cmd-1', deviceId: DEV_1, type: 'reboot', status: 'pending', createdAt: '2026-09-01T00:00:00.000Z',
      delivery: opts.delivery ?? (delivered ? 'delivered' : 'queued_offline'),
      deliverBy,
      ...(opts.cancelReason ? { cancelReason: opts.cancelReason } : {}),
    } as never);
    await mount([alpha({ status } as Partial<DeviceSummary>)], { grid: true });
    fireEvent.click(await screen.findByTestId(`card-reboot-${DEV_1}`));
    expect(deviceActions.sendDeviceCommand).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByTestId('confirm-device-action'));
    await waitFor(() => expect(deviceActions.sendDeviceCommand).toHaveBeenCalledTimes(1));
    return toasts();
  }

  it('does not queue anything until the confirm is accepted, and the dialog names the machine', async () => {
    vi.mocked(deviceActions.sendDeviceCommand).mockResolvedValue({ command: {} } as never);
    await mount([alpha()], { grid: true });
    fireEvent.click(await screen.findByTestId(`card-reboot-${DEV_1}`));
    expect(await screen.findByText(/host-alpha/, { selector: '[role="dialog"] *' })).toBeTruthy();
    expect(deviceActions.sendDeviceCommand).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('confirm-device-action'));
    await waitFor(() => expect(deviceActions.sendDeviceCommand).toHaveBeenCalledWith(DEV_1, 'reboot'));
  });

  it('a cancelled result reports an error toast with the reason, never "sent"', async () => {
    const all = await rebootCardWithStatus('online', { delivery: 'cancelled', cancelReason: 'device_moved_org', deliverBy: null });
    expect(all.find((toast) => toast.type === 'success')).toBeUndefined();
    const error = all.find((toast) => toast.type === 'error');
    expect(error?.message).toMatch(/not sent to host-alpha/i);
    expect(error?.message).toContain('device_moved_org');
  });

  it('online device: reports the command as sent, naming the device', async () => {
    const success = (await rebootCardWithStatus('online')).find((toast) => toast.type === 'success');
    expect(success?.message).toMatch(/sent to host-alpha/i);
    expect(success?.message).not.toMatch(/runs when the device is online/i);
  });

  it.each(['offline', 'maintenance', 'updating', 'pending'])(
    '%s device: reports the runs-when-online copy with its expiry, never a bare "sent"',
    async (status) => {
      const success = (await rebootCardWithStatus(status)).find((toast) => toast.type === 'success');
      expect(success?.message).toMatch(/^Reboot queued for host-alpha\. Runs when the device is online/);
      expect(success?.message).not.toMatch(/sent to/i);
    },
  );

  it('quarantined device: says that it waits for the approval', async () => {
    const success = (await rebootCardWithStatus('quarantined')).find((toast) => toast.type === 'success');
    expect(success?.message).toMatch(/^Reboot queued for host-alpha\. It runs only after somebody approves the device\. It expires .*2026/);
  });

  it('a queued_live result (device online, push missed) reports "sent", not "runs when online"', async () => {
    const success = (await rebootCardWithStatus('online', { delivery: 'queued_live', deliverBy: null })).find((toast) => toast.type === 'success');
    expect(success?.message).toMatch(/sent to host-alpha/i);
    expect(success?.message).not.toMatch(/runs when the device is online/i);
  });

  it('a queued command with no deliverBy omits the expiry clause', async () => {
    const success = (await rebootCardWithStatus('offline', { deliverBy: null })).find((toast) => toast.type === 'success');
    expect(success?.message).toBe('Reboot queued for host-alpha. Runs when the device is online');
  });

  it('trusts the response delivery outcome over a stale device.status snapshot', async () => {
    const success = (await rebootCardWithStatus('offline', { delivered: true })).find((toast) => toast.type === 'success');
    expect(success?.message).toMatch(/sent to host-alpha/i);
  });
});

// One device is asked about by its name, and answered with it, from the card, its row and the bulk bar.
describe('one device: the same questions on the row, the card and the record', () => {
  const NAME = 'Reception PC (host-alpha)';
  const named = (over: Partial<DeviceSummary> = {}) => alpha({ displayName: 'Reception PC', ...over });
  const inMaintenance = () => named({ status: 'maintenance', maintenanceUntil: new Date(Date.now() + 3_600_000).toISOString() } as Partial<DeviceSummary>);

  it.each([
    ['its row or one tick', async () => { await mount([inMaintenance()]); await bulk('maintenance-off', [inMaintenance()]); }],
    ['its card', async () => {
      await mount([inMaintenance()], { grid: true });
      fireEvent.click(await screen.findByTestId(`card-maintenance-${DEV_1}`));
    }],
  ])('End maintenance asks with the name, then ends it: %s', async (_from, start) => {
    vi.mocked(deviceActions.exitMaintenanceMode).mockResolvedValue(undefined as never);
    await start();
    expect(await screen.findByRole('dialog')).toHaveTextContent(NAME);
    expect(deviceActions.exitMaintenanceMode).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('confirm-device-action'));
    await waitFor(() => expect(deviceActions.exitMaintenanceMode).toHaveBeenCalledWith(DEV_1));
    await waitFor(() => expect(toasts()).toEqual([{ type: 'success', message: `Maintenance ended on ${NAME}` }]));
  });

  it('several devices keep the question with the number', async () => {
    await mount(fleet());
    await bulk('maintenance-off', fleet());
    expect(await screen.findByTestId('confirm-bulk-command')).toBeTruthy();
    expect(screen.getByRole('dialog')).toHaveTextContent('3');
  });

  it('Lock of a device that is not online names it and says how long it waits', async () => {
    const away = named({ status: 'offline', os: 'windows', agentVersion: '0.140.0' });
    await mount([away]);
    await bulk('lock', [away]);
    expect(await screen.findByRole('dialog')).toHaveTextContent(NAME);
    expect(screen.getByRole('dialog')).toHaveTextContent(/minutes/);
  });

  it('a quarantined device: the shutdown waits for the approval', async () => {
    const held = named({ status: 'quarantined' } as Partial<DeviceSummary>);
    await mount([held]);
    await bulk('shutdown', [held]);
    expect(await screen.findByRole('dialog')).toHaveTextContent(NAME);
    expect(screen.getByRole('dialog')).toHaveTextContent('runs only after somebody approves the device');
  });

  it('a quarantined device: a queued Lock says when it expires, not that it waits for the approval', async () => {
    const held = named({ status: 'quarantined', os: 'windows', agentVersion: '0.140.0' } as Partial<DeviceSummary>);
    vi.mocked(deviceActions.sendDeviceCommand).mockResolvedValue({ delivery: 'queued_offline', deliverBy: '2026-09-08T00:00:00.000Z' } as never);
    await mount([held]);
    await bulk('lock', [held]);
    fireEvent.click(await screen.findByTestId('confirm-device-action'));
    await waitFor(() => expect(toasts()).toHaveLength(1));
    expect(toasts()[0].message).toMatch(/^Lock queued for Reception PC \(host-alpha\)\. Runs when the device is online — expires .*2026/);
  });

  it.each(['shutdown', 'reboot-safe-mode'])('a connected device in maintenance: the question of %s says that it runs at the next check-in', async (action) => {
    const busy = named({ status: 'maintenance', lastSeenAt: new Date().toISOString() } as Partial<DeviceSummary>);
    await mount([busy]);
    await bulk(action, [busy]);
    expect(await screen.findByRole('dialog')).toHaveTextContent('The device is in maintenance: the command is queued and runs at its next check-in.');
  });

  it('a refusal names the device', async () => {
    vi.mocked(deviceActions.sendDeviceCommand).mockRejectedValue(new Error('Agent refused'));
    await mount([named()]);
    await bulk('reboot', [named()]);
    fireEvent.click(await screen.findByTestId('confirm-device-action'));
    await waitFor(() => expect(toasts()).toEqual([{ type: 'error', message: `${NAME}: Agent refused` }]));
  });

  it('an open question closes when the organization changes', async () => {
    await mount([named()]);
    await bulk('reboot', [named()]);
    await screen.findByTestId('confirm-device-action');
    const before = orgStoreState.currentOrgId;
    try {
      orgStoreState.currentOrgId = 'org-other';
      // The mocked store tells nobody: any redraw of the page reads it again.
      fireEvent.click(screen.getByRole('button', { name: 'Grid view', hidden: true }));
      await waitFor(() => expect(screen.queryByTestId('confirm-device-action')).toBeNull());
    } finally {
      orgStoreState.currentOrgId = before;
    }
  });
});

describe('preview port: Remove from the grid card is confirm-gated (#4009, #3987)', () => {
  it('opens the dialog instead of decommissioning, in the detail page\'s own words', async () => {
    vi.mocked(deviceActions.decommissionDevice).mockResolvedValue(undefined as never);
    await mount([alpha()], { grid: true });
    fireEvent.click(await screen.findByTestId(`card-decommission-${DEV_1}`));

    expect(deviceActions.decommissionDevice).not.toHaveBeenCalled();
    expect(toasts().map((toast) => toast.type)).not.toContain('undo');
    expect(await screen.findByText('Remove host-alpha?')).toBeTruthy();
    expect(screen.getByTestId('remove-choice-uninstall')).toBeChecked();
    const confirmBtn = await screen.findByTestId('confirm-device-action');
    expect(confirmBtn.textContent).toBe('Remove');
    expect(confirmBtn.className).toContain('bg-destructive');
  });

  it('cancelling the dialog decommissions nothing', async () => {
    await mount([alpha()], { grid: true });
    fireEvent.click(await screen.findByTestId(`card-decommission-${DEV_1}`));
    await screen.findByTestId('confirm-device-action');
    fireEvent.click(screen.getByRole('button', { name: /cancel/i }));
    await waitFor(() => expect(screen.queryByTestId('confirm-device-action')).toBeNull());
    expect(deviceActions.decommissionDevice).not.toHaveBeenCalled();
    expect(toasts().map((toast) => toast.type)).not.toContain('undo');
  });

  it('confirming decommissions after the undo window, uninstalling the agent by default', async () => {
    vi.mocked(deviceActions.decommissionDevice).mockResolvedValue(undefined as never);
    await mount([alpha()], { grid: true });
    fireEvent.click(await screen.findByTestId(`card-decommission-${DEV_1}`));
    const confirmBtn = await screen.findByTestId('confirm-device-action');
    await withUndoWindow(() => {
      fireEvent.click(confirmBtn);
      expect(toasts().map((toast) => toast.type)).toContain('undo');
      expect(deviceActions.decommissionDevice).not.toHaveBeenCalled();
    });
    expect(deviceActions.decommissionDevice).toHaveBeenCalledTimes(1);
    expect(deviceActions.decommissionDevice).toHaveBeenCalledWith(DEV_1, { uninstallAgent: true, keepalive: false });
  });

  it('forwards uninstallAgent: false when the operator leaves the agent', async () => {
    vi.mocked(deviceActions.decommissionDevice).mockResolvedValue({ success: true } as never);
    await mount([alpha()], { grid: true });
    fireEvent.click(await screen.findByTestId(`card-decommission-${DEV_1}`));
    fireEvent.click(await screen.findByTestId('remove-choice-leave'));
    await withUndoWindow(() => { fireEvent.click(screen.getByTestId('confirm-device-action')); });
    await waitFor(() => expect(deviceActions.decommissionDevice).toHaveBeenCalledWith(DEV_1, { uninstallAgent: false, keepalive: false }));
  });

  it('one row of the list is removed as its card is: asked by name, with time to undo (#14905)', async () => {
    vi.mocked(deviceActions.decommissionDevice).mockResolvedValue({ success: true } as never);
    await mount([alpha()]);
    await bulk('decommission', [alpha()]);
    expect(screen.queryByTestId('confirm-bulk-remove')).toBeNull();
    expect(await screen.findByRole('dialog')).toHaveTextContent('host-alpha');
    await withUndoWindow(() => {
      fireEvent.click(screen.getByTestId('confirm-device-action'));
      expect(toasts().at(-1)).toMatchObject({ type: 'undo' });
      expect(deviceActions.decommissionDevice).not.toHaveBeenCalled();
    });
    await waitFor(() => expect(deviceActions.decommissionDevice).toHaveBeenCalledWith(DEV_1, { uninstallAgent: true, keepalive: false }));
    expect(deviceActions.bulkDecommissionDevices).not.toHaveBeenCalled();
  });

  it('one row deleted for good is asked by name, and offers "Delete anyway" when the uninstall is not confirmed', async () => {
    mockPermanentDelete(jsonResponse({ error: 'not confirmed', code: 'UNINSTALL_NOT_CONFIRMED', uninstallState: 'pending' }, 409));
    await mount([alpha({ status: 'decommissioned' })]);
    await bulk('permanent-delete', [alpha({ status: 'decommissioned' })]);
    await withUndoWindow(() => { fireEvent.click(screen.getByTestId('confirm-device-action')); });
    await waitFor(() => expect(deleteCalls()).toHaveLength(1));
    expect(deviceActions.startBulkPurge).not.toHaveBeenCalled();
    expect(await screen.findByRole('dialog')).toHaveTextContent('host-alpha');
  });

  it('several rows keep the question of the bulk bar', async () => {
    await mount([alpha(), beta()]);
    await bulk('decommission', [alpha(), beta()]);
    expect(await screen.findByTestId('confirm-bulk-remove')).toBeInTheDocument();
  });
});

// One device: the wait for Undo and "Delete anyway?" are the record page's own.
describe('Remove and Delete permanently for one device', () => {
  const removed = (row: DeviceSummary) => ({ ...row, status: 'decommissioned' }) as DeviceSummary;
  const refused = () => jsonResponse({ error: 'not confirmed', code: 'UNINSTALL_NOT_CONFIRMED', uninstallState: 'failed' }, 409);
  const FORCE = 'permanent-delete-force-confirm';
  /** Asks for the action on one row and confirms it; the time for Undo starts. */
  const confirmed = async (action: string, row: DeviceSummary) => {
    await bulk(action, [row]);
    await act(async () => { fireEvent.click(screen.getByTestId('confirm-device-action')); });
  };
  const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const deletedIds = () => deleteCalls().map(([url]) => String(url).split('/')[2]);
  const undoToasts = () => toasts().filter((toast) => toast.type === 'undo');

  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], shouldAdvanceTime: true }); });
  afterEach(async () => {
    // Whatever still waits ends inside its own test.
    await wait(6000);
    vi.useRealTimers();
    orgStoreState.organizations = [];
  });

  it.each(['permanent-delete', 'decommission'])('%s confirmed twice: the second is refused, and Undo stops the only one', async (action) => {
    const row = action === 'decommission' ? alpha() : removed(alpha());
    await mount([row]);
    await confirmed(action, row);
    await confirmed(action, row);
    expect(undoToasts()).toHaveLength(1);
    expect(messages().at(-1)).toBe('This device is already being removed. Use Undo to stop it.');
    act(() => undoToasts()[0]!.onUndo!());
    await wait(6000);
    expect(deleteCalls()).toHaveLength(0);
    expect(deviceActions.decommissionDevice).not.toHaveBeenCalled();
  });

  it('a device that waits for Undo is left out of the bulk removal of several', async () => {
    vi.mocked(deviceActions.bulkDecommissionDevices).mockResolvedValue({ succeeded: 1, failed: [] } as never);
    await mount([alpha(), beta()]);
    await confirmed('decommission', alpha());
    await bulk('decommission', [alpha(), beta()]);
    await act(async () => { fireEvent.click(screen.getByTestId('confirm-bulk-remove')); });
    expect(vi.mocked(deviceActions.bulkDecommissionDevices).mock.calls[0]![0]).toEqual([{ id: DEV_2, hostname: 'host-beta' }]);
    expect(messages()).toContain('host-alpha: This device is already being removed. Use Undo to stop it.');
    act(() => undoToasts()[0]!.onUndo!());
    await wait(6000);
    expect(deviceActions.decommissionDevice).not.toHaveBeenCalled();
  });

  it('two refusals: the open question stays with the first device, the second is asked after it', async () => {
    mockPermanentDelete(refused(), refused());
    const rows = [removed(alpha()), removed(beta())];
    await mount(rows);
    await confirmed('permanent-delete', rows[0]!);
    await confirmed('permanent-delete', rows[1]!);
    await wait(5000);
    expect(deletedIds()).toEqual([DEV_1, DEV_2]);
    expect(screen.getByRole('dialog')).toHaveTextContent('host-alpha');

    // A double click answers the first question only.
    await act(async () => { fireEvent.click(screen.getByTestId(FORCE)); });
    expect(screen.queryByTestId(FORCE)).toBeNull();
    expect(deletedIds()).toEqual([DEV_1, DEV_2, DEV_1]);
    expect(JSON.parse(String((deleteCalls()[2]![1] as RequestInit).body))).toEqual({ force: true });

    await wait(1000);
    expect(screen.getByRole('dialog')).toHaveTextContent('host-beta');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /cancel/i })); });
    await wait(1000);
    expect(screen.queryByTestId(FORCE)).toBeNull();
    expect(deletedIds()).toHaveLength(3);
  });

  it('a refusal that arrives on another page is a message that names the device and the reason', async () => {
    mockPermanentDelete(refused());
    await mount([removed(alpha())]);
    await confirmed('permanent-delete', removed(alpha()));
    cleanup();
    await wait(5000);
    expect(deletedIds()).toEqual([DEV_1]);
    expect(toasts().at(-1)).toEqual({
      type: 'error',
      message: 'Failed to delete host-alpha. The uninstall command ran on the device but reported a failure.',
    });
  });

  it('a question that was still waiting for its turn when the person left becomes a message', async () => {
    mockPermanentDelete(refused(), refused());
    const rows = [removed(alpha()), removed(beta())];
    await mount(rows);
    await confirmed('permanent-delete', rows[0]!);
    await confirmed('permanent-delete', rows[1]!);
    await wait(5000);
    vi.mocked(showToast).mockClear();
    cleanup();
    expect(messages()).toEqual(['Failed to delete host-beta. The uninstall command ran on the device but reported a failure.']);
  });

  it('a reload during the wait sends what was confirmed, once, in a request that outlives the page', async () => {
    await mount([alpha(), removed(beta())]);
    await confirmed('decommission', alpha());
    await confirmed('permanent-delete', removed(beta()));
    await act(async () => { window.dispatchEvent(new Event('pagehide')); });
    expect(vi.mocked(deviceActions.decommissionDevice).mock.calls).toEqual([[DEV_1, { uninstallAgent: true, keepalive: true }]]);
    expect(deleteCalls()).toHaveLength(1);
    expect(deleteCalls()[0]![1]).toMatchObject({ keepalive: true });
    await wait(6000);
    expect(deviceActions.decommissionDevice).toHaveBeenCalledTimes(1);
    expect(deleteCalls()).toHaveLength(1);
  });

  it('two devices with one hostname in two organizations: every question and message says which one', async () => {
    orgStoreState.organizations = [{ id: 'org-1', name: 'Org One' }, { id: 'org-2', name: 'Org Two' }];
    mockPermanentDelete(refused());
    const mine = removed(alpha({ hostname: 'pc-1', displayName: 'Front desk' }));
    const other = beta({ hostname: 'pc-1', orgId: 'org-2', orgName: 'Org Two' });
    await mount([mine, other]);

    await bulk('decommission', [other]);
    expect(screen.getByRole('dialog')).toHaveTextContent('Remove pc-1 (Org Two)?');
    await act(async () => { fireEvent.click(screen.getByTestId('confirm-device-action')); });
    expect(messages().at(-1)).toBe('Removing "pc-1 (Org Two)"...');

    await bulk('permanent-delete', [mine]);
    expect(screen.getByRole('dialog')).toHaveTextContent('Delete Front desk (pc-1, Org One) permanently?');
    await act(async () => { fireEvent.click(screen.getByTestId('confirm-device-action')); });
    expect(messages().at(-1)).toBe('Permanently deleting "Front desk (pc-1, Org One)"...');
    await wait(5000);
    expect(messages()).toContain('pc-1 (Org Two) has been removed');
    expect(screen.getByRole('dialog')).toHaveTextContent('Deleting Front desk (pc-1, Org One) now');
    await act(async () => { fireEvent.click(screen.getByTestId(FORCE)); });
    expect(messages().at(-1)).toBe('Front desk (pc-1, Org One) has been permanently deleted');
  });
});

describe('preview port: restore', () => {
  it('a grid card restore stays ungated: it is the recovery path, not a destructive one', async () => {
    await mount([alpha({ status: 'decommissioned' })], { grid: true });
    const keyBefore = refreshKey();
    fireEvent.click(await screen.findByTestId(`card-restore-${DEV_1}`));
    await waitFor(() => expect(restoreCalls()).toEqual([DEV_1]));
    expect(screen.queryByTestId('confirm-device-action')).toBeNull();
    // The restored device leaves the removed list only if the list reads again.
    await waitFor(() => expect(refreshKey()).toBeGreaterThan(keyBefore));
  });

  it('shows the device-limit refusal when a single restore is refused, and does not read the list again', async () => {
    vi.mocked(fetchWithAuth).mockImplementation(async (url: string) => {
      if (url === `/devices/${DEV_1}/restore`) {
        return {
          ok: false, status: 403,
          json: async () => ({ error: 'Device limit reached', code: 'DEVICE_LIMIT_REACHED', currentDevices: 25, maxDevices: 25 }),
        } as unknown as Response;
      }
      return jsonResponse({ data: [] });
    });
    await mount([alpha({ status: 'decommissioned' })], { grid: true });
    fireEvent.click(await screen.findByTestId(`card-restore-${DEV_1}`));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'Device limit reached' })));
    expect(toasts().some((toast) => toast.type === 'success')).toBe(false);
  });
});

describe('preview port: single-device actions refuse network rows (#4014), from the grid card', () => {
  it('refuses reboot: no command queued on the asset id, no dialog', async () => {
    await mount([printer()], { grid: true });
    fireEvent.click(await screen.findByTestId(`card-reboot-${NET_1}`));
    await waitFor(() => expect(messages()).toContainEqual(expect.stringMatching(/applies to agent devices only/i)));
    expect(deviceActions.sendDeviceCommand).not.toHaveBeenCalled();
    expect(screen.queryByTestId('confirm-device-action')).toBeNull();
  });

  it('refuses decommission: no undo toast, no DELETE', async () => {
    await mount([printer()], { grid: true });
    fireEvent.click(await screen.findByTestId(`card-decommission-${NET_1}`));
    await waitFor(() => expect(messages()).toContainEqual(expect.stringMatching(/applies to agent devices only/i)));
    expect(deviceActions.decommissionDevice).not.toHaveBeenCalled();
    expect(screen.queryByTestId('confirm-device-action')).toBeNull();
    expect(toasts().map((toast) => toast.type)).not.toContain('undo');
  });

  it('refuses the same action from the list kebab (one guard, both surfaces)', async () => {
    await mount([printer()]);
    await bulk('reboot', [printer()]);
    await waitFor(() => expect(messages()).toContainEqual(expect.stringMatching(/applies to agent devices only/i)));
    expect(sendBulkCommand).not.toHaveBeenCalled();
    expect(deviceActions.sendDeviceCommand).not.toHaveBeenCalled();
    expect(screen.queryByTestId('confirm-bulk-command')).toBeNull();
  });

  it('refuses edit-details: never opens a device page for an asset id', async () => {
    await mount([printer()], { grid: true });
    fireEvent.click(await screen.findByTestId(`card-edit-details-${NET_1}`));
    await waitFor(() => expect(messages()).toContainEqual(expect.stringMatching(/applies to agent devices only/i)));
    expect(navigateTo).not.toHaveBeenCalledWith(expect.stringContaining('#details'));
  });

  it('edit-details opens the device on its Details tab', async () => {
    await mount([alpha()], { grid: true });
    fireEvent.click(await screen.findByTestId(`card-edit-details-${DEV_1}`));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith(`/devices/${DEV_1}#details`));
  });

  it('still runs the action for an agent row (the guard is not a blanket block)', async () => {
    vi.mocked(deviceActions.sendDeviceCommand).mockResolvedValue(undefined as never);
    await mount([alpha()], { grid: true });
    fireEvent.click(await screen.findByTestId(`card-reboot-${DEV_1}`));
    fireEvent.click(await screen.findByTestId('confirm-device-action'));
    await waitFor(() => expect(deviceActions.sendDeviceCommand).toHaveBeenCalledWith(DEV_1, 'reboot'));
  });
});

describe('preview port: opening a card routes by device class (#1424)', () => {
  it('routes a network card to the native /devices/network/:id page', async () => {
    await mount([printer()], { grid: true });
    fireEvent.click(await screen.findByTestId(`card-open-${NET_1}`));
    expect(navigateTo).toHaveBeenCalledWith(`/devices/network/${NET_1}`);
  });

  it('routes an agent card to the /devices/:id page', async () => {
    await mount([alpha()], { grid: true });
    fireEvent.click(await screen.findByTestId(`card-open-${DEV_1}`));
    expect(navigateTo).toHaveBeenCalledWith(`/devices/${DEV_1}`);
  });
});

// ---------------------------------------------------------------------------
// Restore and permanent delete
// ---------------------------------------------------------------------------
describe('preview port: bulk restore and bulk permanent delete (#2787)', () => {
  const removed = () => [alpha({ status: 'decommissioned' }), beta({ status: 'decommissioned' })];

  it('bulk Restore calls bulkRestoreDevices with the selected ids, toasts success and reads the list again', async () => {
    vi.mocked(deviceActions.bulkRestoreDevices).mockResolvedValue({
      succeeded: [{ deviceId: DEV_1, uninstallAlreadyDispatched: false }, { deviceId: DEV_2, uninstallAlreadyDispatched: false }],
      failed: [],
    });
    await mount(removed());
    const keyBefore = refreshKey();
    await bulk('restore', removed());
    await waitFor(() => expect(deviceActions.bulkRestoreDevices).toHaveBeenCalledTimes(1));
    expect(vi.mocked(deviceActions.bulkRestoreDevices).mock.calls[0]![0]).toEqual([DEV_1, DEV_2]);
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: '2 devices restored' })));
    await waitFor(() => expect(refreshKey()).toBeGreaterThan(keyBefore));
  });

  it('a single row restore from the list goes through bulk Restore with that one id, ungated', async () => {
    vi.mocked(deviceActions.bulkRestoreDevices).mockResolvedValue({ succeeded: [{ deviceId: DEV_1, uninstallAlreadyDispatched: false }], failed: [] });
    await mount(removed());
    await bulk('restore', [removed()[0]!]);
    await waitFor(() => expect(deviceActions.bulkRestoreDevices).toHaveBeenCalledWith([DEV_1]));
    expect(screen.queryByTestId('confirm-device-action')).toBeNull();
    expect(screen.queryByTestId('confirm-bulk-command')).toBeNull();
  });

  it('warns separately when a restored device had already received its uninstall', async () => {
    vi.mocked(deviceActions.bulkRestoreDevices).mockResolvedValue({
      succeeded: [{ deviceId: DEV_1, uninstallAlreadyDispatched: true }, { deviceId: DEV_2, uninstallAlreadyDispatched: false }],
      failed: [],
    });
    await mount(removed());
    await bulk('restore', removed());
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'warning', message: expect.stringContaining('reinstalled') }),
    ));
  });

  it('names the device-limit refusal when a bulk restore stops at the limit', async () => {
    vi.mocked(deviceActions.bulkRestoreDevices).mockResolvedValue({
      succeeded: [{ deviceId: DEV_1, uninstallAlreadyDispatched: false }],
      failed: [{ deviceId: DEV_2, code: 'DEVICE_LIMIT_REACHED', message: 'Device limit reached' }],
    });
    await mount(removed());
    await bulk('restore', removed());
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'error', message: '1 device restored; 1 failed', detail: 'Device limit reached' }),
    ));
  });

  it('reports a partial bulk-restore failure as an error, not a success', async () => {
    vi.mocked(deviceActions.bulkRestoreDevices).mockResolvedValue({
      succeeded: [{ deviceId: DEV_1, uninstallAlreadyDispatched: false }],
      failed: [{ deviceId: DEV_2, code: 'NOT_REMOVED', message: 'nope' }],
    });
    await mount(removed());
    await bulk('restore', removed());
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: '1 device restored; 1 failed' })));
    expect(toasts().some((toast) => toast.type === 'success')).toBe(false);
  });

  it('bulk Delete permanently confirms with a typed count, then polls the run to completion and reads the list again', async () => {
    vi.mocked(deviceActions.startBulkPurge).mockResolvedValue({ jobId: 'job-1', accepted: 2, rejected: [] });
    vi.mocked(deviceActions.fetchPurgeRun)
      .mockResolvedValueOnce({ state: 'active', progress: { done: 1, total: 2 }, result: null, failedReason: null })
      .mockResolvedValue({ state: 'completed', progress: { done: 2, total: 2 }, result: { purged: [DEV_1, DEV_2], skipped: [] }, failedReason: null });
    await mount(removed());
    const keyBefore = refreshKey();
    await bulk('permanent-delete', removed());

    expect(await screen.findByTestId('bulk-purge-count')).toBeInTheDocument();
    expect(deviceActions.startBulkPurge).not.toHaveBeenCalled();
    fireEvent.change(screen.getByTestId('bulk-purge-count'), { target: { value: '2' } });

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      fireEvent.click(screen.getByTestId('confirm-bulk-purge'));
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(deviceActions.startBulkPurge).toHaveBeenCalledWith([DEV_1, DEV_2]);
      await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
      await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    } finally {
      vi.useRealTimers();
    }
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: '2 devices permanently deleted' })));
    await waitFor(() => expect(refreshKey()).toBeGreaterThan(keyBefore));
  });

  async function runPurgeToCompletion(result: { purged: string[]; skipped: Array<{ deviceId: string; code: string }> }) {
    vi.mocked(deviceActions.startBulkPurge).mockResolvedValue({ jobId: 'job-1', accepted: 2, rejected: [] });
    vi.mocked(deviceActions.fetchPurgeRun).mockResolvedValue({ state: 'completed', progress: { done: 2, total: 2 }, result, failedReason: null });
    await mount(removed());
    await bulk('permanent-delete', removed());
    fireEvent.change(await screen.findByTestId('bulk-purge-count'), { target: { value: '2' } });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      fireEvent.click(screen.getByTestId('confirm-bulk-purge'));
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    } finally {
      vi.useRealTimers();
    }
  }

  it('words a partial bulk purge without repeating "skipped" or nesting parentheses', async () => {
    await runPurgeToCompletion({ purged: [DEV_1], skipped: [{ deviceId: DEV_2, code: 'UNINSTALL_NOT_CONFIRMED' }] });
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({
      type: 'warning',
      message: '1 device permanently deleted; 1 skipped because its agent never confirmed the uninstall. Delete it on its own from the device page.',
    }));
  });

  it('words a bulk purge that deleted nothing with the same reason text', async () => {
    await runPurgeToCompletion({
      purged: [],
      skipped: [{ deviceId: DEV_1, code: 'UNINSTALL_NOT_CONFIRMED' }, { deviceId: DEV_2, code: 'UNINSTALL_NOT_CONFIRMED' }],
    });
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({
      type: 'warning',
      message: 'No device was deleted. 2 skipped because their agents never confirmed the uninstall. Delete them one at a time from the device page.',
    }));
  });

  it('names the skipped devices when a run completes with refusals', async () => {
    await runPurgeToCompletion({ purged: [DEV_1], skipped: [{ deviceId: DEV_2, code: 'UNINSTALL_PENDING' }] });
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'warning', message: expect.stringContaining('1 skipped: the uninstall of the agent is still pending.') }),
    ));
  });

  it('labels UNINSTALL_NOT_CONFIRMED skips in a completed bulk purge', async () => {
    await runPurgeToCompletion({
      purged: [],
      skipped: [{ deviceId: DEV_1, code: 'UNINSTALL_NOT_CONFIRMED' }, { deviceId: DEV_2, code: 'UNINSTALL_NOT_CONFIRMED' }],
    });
    await waitFor(() => {
      expect(messages().some((m) => /2/.test(m) && /never confirmed/i.test(m) && !m.includes('UNINSTALL_NOT_CONFIRMED'))).toBe(true);
    });
  });

  it('names devices left out at start without claiming anything is already deleted', async () => {
    vi.mocked(deviceActions.startBulkPurge).mockResolvedValue({
      jobId: 'job-3', accepted: 1,
      rejected: [{ deviceId: DEV_1, code: 'UNINSTALL_NOT_CONFIRMED' }, { deviceId: DEV_2, code: 'SOME_OTHER_CODE' }],
    } as Awaited<ReturnType<typeof deviceActions.startBulkPurge>>);
    vi.mocked(deviceActions.fetchPurgeRun).mockResolvedValue({ state: 'waiting', progress: { done: 0, total: 1 }, result: null, failedReason: null });
    await mount(removed());
    await bulk('permanent-delete', removed());
    fireEvent.change(await screen.findByTestId('bulk-purge-count'), { target: { value: '2' } });
    fireEvent.click(screen.getByTestId('confirm-bulk-purge'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({
      type: 'warning',
      message: '1 skipped because its agent never confirmed the uninstall. Delete it on its own from the device page. 1 skipped: the device could not be deleted.',
    }));
    expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('permanently deleted') }));
  });

  it('surfaces a whole-selection rejection and never starts polling', async () => {
    vi.mocked(deviceActions.startBulkPurge).mockRejectedValue(new Error('No selected device can be permanently deleted'));
    await mount(removed());
    await bulk('permanent-delete', removed());
    fireEvent.change(await screen.findByTestId('bulk-purge-count'), { target: { value: '2' } });
    fireEvent.click(screen.getByTestId('confirm-bulk-purge'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'error', message: 'No selected device can be permanently deleted' }),
    ));
    expect(deviceActions.fetchPurgeRun).not.toHaveBeenCalled();
  });

  it('reports a failed run with the reason instead of a silent stall', async () => {
    vi.mocked(deviceActions.startBulkPurge).mockResolvedValue({ jobId: 'job-2', accepted: 2, rejected: [] });
    vi.mocked(deviceActions.fetchPurgeRun).mockResolvedValue({ state: 'failed', progress: { done: 0, total: 2 }, result: null, failedReason: 'Redis went away' });
    await mount(removed());
    await bulk('permanent-delete', removed());
    fireEvent.change(await screen.findByTestId('bulk-purge-count'), { target: { value: '2' } });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      fireEvent.click(screen.getByTestId('confirm-bulk-purge'));
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(deviceActions.startBulkPurge).toHaveBeenCalled();
      await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    } finally {
      vi.useRealTimers();
    }
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'error', message: expect.stringContaining('Redis went away') }),
    ));
  });
});

describe('preview port: single permanent delete from the grid card (#2787, #5023, #11153)', () => {
  const removedOne = () => [alpha({ status: 'decommissioned' })];

  async function confirmFirstDialog() {
    await mount(removedOne(), { grid: true });
    fireEvent.click(await screen.findByTestId(`card-permanent-delete-${DEV_1}`));
    const confirmBtn = await screen.findByTestId('confirm-device-action');
    await withUndoWindow(() => { fireEvent.click(confirmBtn); });
  }

  it('opens a purge-framed confirm dialog instead of deleting immediately', async () => {
    await mount(removedOne(), { grid: true });
    fireEvent.click(await screen.findByTestId(`card-permanent-delete-${DEV_1}`));
    expect(await screen.findByText('Delete host-alpha permanently?')).toBeTruthy();
    expect(screen.getByText(/deletes all history for this device/i)).toBeTruthy();
    const confirmBtn = screen.getByTestId('confirm-device-action');
    expect(confirmBtn.textContent).toBe('Delete permanently');
    expect(confirmBtn.className).toContain('bg-destructive');
    expect(deleteCalls()).toHaveLength(0);
    expect(toasts().some((toast) => toast.type === 'undo')).toBe(false);
  });

  it('cancelling deletes nothing', async () => {
    await mount(removedOne(), { grid: true });
    fireEvent.click(await screen.findByTestId(`card-permanent-delete-${DEV_1}`));
    await screen.findByTestId('confirm-device-action');
    fireEvent.click(screen.getByRole('button', { name: /cancel/i }));
    await waitFor(() => expect(screen.queryByTestId('confirm-device-action')).toBeNull());
    expect(deleteCalls()).toHaveLength(0);
  });

  it('confirming deletes after the undo window with a bodyless first request, names the device in the undo toast, and reads the list again', async () => {
    mockPermanentDelete(jsonResponse({ success: true }));
    await mount(removedOne(), { grid: true });
    const keyBefore = refreshKey();
    fireEvent.click(await screen.findByTestId(`card-permanent-delete-${DEV_1}`));
    const confirmBtn = await screen.findByTestId('confirm-device-action');
    await withUndoWindow(() => {
      fireEvent.click(confirmBtn);
      expect(toasts()).toContainEqual(expect.objectContaining({ type: 'undo', message: expect.stringContaining('host-alpha') }));
      expect(deleteCalls()).toHaveLength(0);
    });
    expect(deleteCalls()).toHaveLength(1);
    expect(String(deleteCalls()[0][0])).toBe(`/devices/${DEV_1}/permanent`);
    expect((deleteCalls()[0][1] as RequestInit).body).toBeUndefined();
    await waitFor(() => expect(toasts()).toContainEqual(expect.objectContaining({ type: 'success', message: expect.stringContaining('host-alpha') })));
    await waitFor(() => expect(refreshKey()).toBeGreaterThan(keyBefore));
  });

  it('ignores a stray legacy `warning` field instead of resurrecting the old toast', async () => {
    mockPermanentDelete(jsonResponse({ success: true, warning: 'The agent could not be reached for remote uninstall.' }));
    await confirmFirstDialog();
    await waitFor(() => expect(toasts()).toContainEqual(expect.objectContaining({ type: 'success' })));
    expect(toasts().some((toast) => toast.type === 'warning')).toBe(false);
  });

  const notConfirmed = (uninstallState: string) =>
    jsonResponse({ error: 'Agent uninstall was not confirmed', code: 'UNINSTALL_NOT_CONFIRMED', uninstallState }, 409);

  it('shows the force dialog with the state copy and no error toast, and does not force the first request', async () => {
    mockPermanentDelete(notConfirmed('expired'));
    await confirmFirstDialog();
    expect(await screen.findByTestId('permanent-delete-force-confirm')).toBeTruthy();
    expect(screen.getByText('The agent did not confirm removal')).toBeTruthy();
    expect(screen.getByText(/never came back to collect the uninstall/i)).toBeTruthy();
    expect(deleteCalls()).toHaveLength(1);
    expect((deleteCalls()[0][1] as RequestInit).body).toBeUndefined();
    expect(toasts().some((toast) => toast.type === 'error')).toBe(false);
  });

  it('Delete anyway re-sends the DELETE with { force: true } and toasts success', async () => {
    mockPermanentDelete(notConfirmed('failed'), jsonResponse({ success: true }));
    await confirmFirstDialog();
    expect(await screen.findByText(/reported a failure/i)).toBeTruthy();
    fireEvent.click(await screen.findByTestId('permanent-delete-force-confirm'));
    await waitFor(() => expect(deleteCalls()).toHaveLength(2));
    expect((deleteCalls()[1][1] as RequestInit).body).toBe(JSON.stringify({ force: true }));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'success', message: expect.stringContaining('host-alpha') }),
    ));
    await waitFor(() => expect(screen.queryByTestId('permanent-delete-force-confirm')).toBeNull());
  });

  it('cancelling the force dialog sends no second request', async () => {
    mockPermanentDelete(notConfirmed('none'));
    await confirmFirstDialog();
    await screen.findByTestId('permanent-delete-force-confirm');
    fireEvent.click(screen.getByRole('button', { name: /cancel/i }));
    await waitFor(() => expect(screen.queryByTestId('permanent-delete-force-confirm')).toBeNull());
    expect(deleteCalls()).toHaveLength(1);
  });

  it('a different 409 still toasts an error and shows no force dialog', async () => {
    mockPermanentDelete(jsonResponse({ error: 'Uninstall still pending', code: 'UNINSTALL_PENDING' }, 409));
    await confirmFirstDialog();
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'error', message: expect.stringContaining('Uninstall still pending') }),
    ));
    expect(screen.queryByTestId('permanent-delete-force-confirm')).toBeNull();
    expect(deleteCalls()).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Wake
// ---------------------------------------------------------------------------
describe('preview port: wake refusals and outcomes (the new list sends one row for a single wake)', () => {
  beforeEach(async () => {
    const actual = await vi.importActual<typeof import('../../services/deviceActions')>('../../services/deviceActions');
    vi.mocked(deviceActions.requestBulkWakeCommand).mockImplementation(actual.requestBulkWakeCommand);
  });
  afterEach(() => {
    vi.mocked(deviceActions.requestBulkWakeCommand).mockReset();
  });

  async function wake(rows: DeviceSummary[]) {
    await mount(rows);
    await bulk('wake', rows);
    fireEvent.click(await screen.findByTestId('confirm-bulk-command'));
  }

  it.each([
    [412, { code: 'TARGET_ONLINE', error: 'Target device is already online.' }],
    [200, { success: false, code: 'TARGET_ONLINE', error: 'Target device is already online.' }],
  ])('a refusal at HTTP %s toasts once', async (status, body) => {
    await mount(fleet());
    vi.mocked(fetchWithAuth).mockResolvedValue(jsonResponse(body, status));
    await bulk('wake', fleet());
    fireEvent.click(await screen.findByTestId('confirm-bulk-command'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'error', message: 'Target device is already online.' }));
    expect(showToast).toHaveBeenCalledTimes(1);
  });

  it.each([
    [{ succeeded: [{ deviceId: DEV_1 }], failed: [] }, 'success', 'Sent to 1, skipped 0'],
    [{ succeeded: [], failed: [{ deviceId: DEV_1, code: 'TARGET_ONLINE' }] }, 'success', 'Sent to 0, skipped 1: 1 already online'],
    [{ succeeded: [{ deviceId: DEV_1 }], failed: [{ deviceId: DEV_2, code: 'NO_RELAY' }] }, 'warning', 'Sent to 1, skipped 1: 1 with no online peer at their site'],
    [{ succeeded: [], failed: [{ deviceId: DEV_1, code: 'NEW_CODE', message: 'Blocked by wake policy' }] }, 'error', 'Sent to 0, skipped 1: 1 could not be woken'],
  ])('reports bulk outcomes without an extra toast', async (body, type, message) => {
    await mount(fleet());
    vi.mocked(fetchWithAuth).mockResolvedValue(jsonResponse(body));
    await bulk('wake', fleet());
    fireEvent.click(await screen.findByTestId('confirm-bulk-command'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type, message }));
    expect(showToast).toHaveBeenCalledTimes(1);
  });

  it('uses the auth redirect without an error toast on a 401', async () => {
    await mount([alpha()]);
    vi.mocked(fetchWithAuth).mockResolvedValue(jsonResponse({ error: 'Unauthorized' }, 401));
    await bulk('wake', [alpha()]);
    await waitFor(() => expect(handleSessionExpired).toHaveBeenCalledTimes(1));
    expect(showToast).not.toHaveBeenCalled();
  });

  it('reports "Sent to N, skipped M" with skips grouped by code', async () => {
    await mount(fleet());
    vi.mocked(fetchWithAuth).mockResolvedValue(jsonResponse({
      succeeded: [{ deviceId: DEV_1 }],
      failed: [
        { deviceId: DEV_2, code: 'TARGET_ONLINE', message: 'Already online' },
        { deviceId: DEV_3, code: 'TARGET_ONLINE', message: 'Already online' },
      ],
    }));
    await bulk('wake', fleet());
    fireEvent.click(await screen.findByTestId('confirm-bulk-command'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'success', message: 'Sent to 1, skipped 2: 2 already online' }));
    expect(showToast).toHaveBeenCalledTimes(1);
  });

  it('wakes one row at once, without a question, and names it', async () => {
    const row = alpha({ status: 'offline', displayName: 'Reception PC' });
    await mount([row]);
    vi.mocked(fetchWithAuth).mockResolvedValue(jsonResponse({ relay: { hostname: 'host-relay' }, broadcast: '192.0.2.255' }));
    await bulk('wake', [row]);
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => expect(toasts()[0]?.type).toBe('success'));
    expect(toasts()[0].message).toContain('Reception PC (host-alpha)');
    expect(urlsFetched()).not.toContain('/devices/bulk/commands');
  });

  it('asks before it wakes several', async () => {
    await mount(fleet());
    await bulk('wake', fleet());
    expect(await screen.findByTestId('confirm-bulk-command')).toBeTruthy();
    expect(screen.getByRole('dialog')).toHaveTextContent('3');
  });
});

// ---------------------------------------------------------------------------
// Bulk Lock (#14375): offered only where the agent can lock the session
// ---------------------------------------------------------------------------
describe('preview port: bulk Lock skips devices whose agent cannot lock (#14375)', () => {
  const win = () => alpha({ os: 'windows', agentVersion: '0.134.0' });
  const mac = () => beta({ os: 'macos', agentVersion: '0.140.0' });
  const oldWin = () => gamma({ os: 'windows', agentVersion: '0.133.0' });

  it('skips macOS and older agents with the reason, then confirms and locks the rest', async () => {
    vi.mocked(sendBulkCommand).mockResolvedValue({ commands: [{}], failed: [], skipped: [] } as never);
    const rows = [win(), mac(), oldWin()];
    await mount(rows);
    await bulk('lock', rows);

    const warning = toasts().find((toast) => toast.type === 'warning');
    expect(warning?.message).toMatch(/Lock skips 2 of the selected devices/);
    expect(warning?.message).toMatch(/not supported on macOS \(1\)/);
    expect(warning?.message).toMatch(/needs agent 0\.134\.0 or later \(1\)/);
    expect(sendBulkCommand).not.toHaveBeenCalled();
    // The window that asks says it too, in the same words: the toast stands behind it.
    expect(await screen.findByRole('dialog')).toHaveTextContent(warning!.message);

    expect(screen.getByRole('dialog')).toHaveTextContent('host-alpha');

    vi.mocked(deviceActions.sendDeviceCommand).mockResolvedValue({ delivery: 'delivered' } as never);
    fireEvent.click(await screen.findByTestId('confirm-device-action'));
    await waitFor(() => expect(deviceActions.sendDeviceCommand).toHaveBeenCalledWith(DEV_1, 'lock'));
  });

  it('says nothing about skipped devices when every ticked device locks', async () => {
    await mount([win()]);
    await bulk('lock', [win()]);
    expect(await screen.findByRole('dialog')).not.toHaveTextContent('Lock skips');
  });

  it.each(['lock', 'reboot'])('a Lock that skipped devices and was cancelled leaves no note in the next window (%s)', async (next) => {
    await mount([win(), mac()]);
    await bulk('lock', [win(), mac()]);
    expect(await screen.findByRole('dialog')).toHaveTextContent('Lock skips');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await bulk(next, [win()]);
    expect(await screen.findByRole('dialog')).not.toHaveTextContent('Lock skips');
  });

  it('tells the user an offline device waits 15 minutes, in the confirm and in the result', async () => {
    const offline = gamma({ os: 'linux', agentVersion: '0.134.0', status: 'offline' });
    vi.mocked(sendBulkCommand).mockResolvedValue({
      commands: [{}, {}], failed: [], skipped: [], queuedOffline: [offline.id],
    } as never);
    const rows = [win(), offline];
    await mount(rows);
    await bulk('lock', rows);

    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('1 offline');
    expect(dialog).toHaveTextContent('reconnects within 15 minutes; after that the lock expires and never runs');
    expect(dialog.textContent).not.toContain('queued for next check-in');

    fireEvent.click(screen.getByTestId('confirm-bulk-command'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'success', message: 'Lock sent to 1 device. Lock queued for 1 device. It expires if the device does not check in within 15 minutes.',
    })));
    expect(messages().some((m) => /It runs when/.test(m))).toBe(false);
  });

  it('refuses outright, sending nothing, when no selected device can be locked', async () => {
    const rows = [mac(), oldWin()];
    await mount(rows);
    await bulk('lock', rows);

    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'error', message: expect.stringMatching(/Lock can't run on any of the selected devices/),
    })));
    expect(screen.queryByTestId('confirm-bulk-command')).toBeNull();
    expect(sendBulkCommand).not.toHaveBeenCalled();
  });

  it('reports devices the API skipped, with the reason, and is not a success when nothing was sent', async () => {
    vi.mocked(sendBulkCommand).mockResolvedValue({
      commands: [],
      failed: [],
      skipped: [{ deviceId: DEV_1, code: 'AGENT_UPGRADE_REQUIRED', message: 'x', minAgentVersion: '0.134.0' }],
    } as never);
    const rows = [win(), beta({ os: 'windows', agentVersion: '0.134.0' })];
    await mount(rows);
    await bulk('lock', rows);
    fireEvent.click(await screen.findByTestId('confirm-bulk-command'));

    await waitFor(() => expect(sendBulkCommand).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'warning', message: expect.stringMatching(/1 skipped \(needs agent 0\.134\.0 or later\)/),
    })));
    expect(messages().some((m) => /already pending/.test(m))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Page chrome: add menu, empty state, heading, view toggle
// ---------------------------------------------------------------------------
describe('preview port: header "Add" split menu (#5213)', () => {
  beforeEach(() => { window.location.hash = ''; });

  it('opens the menu and selecting "Add network asset…" sets the hash and closes the menu', async () => {
    await mount([]);
    expect(screen.queryByRole('menu')).toBeNull();
    fireEvent.click(screen.getByTestId('devices-page-add-menu-trigger'));
    expect(screen.getByRole('menu')).toBeTruthy();
    fireEvent.click(screen.getByTestId('devices-page-add-menu-network-asset'));
    expect(window.location.hash).toBe('#add-network-asset');
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('does not offer "Install agent…" to a role that cannot mint enrollment keys (#7217)', async () => {
    permState.grants = new Set(['devices:write']);
    try {
      await mount([]);
      fireEvent.click(screen.getByTestId('devices-page-add-menu-trigger'));
      expect(screen.getByRole('menu')).toBeTruthy();
      expect(screen.queryByTestId('devices-page-add-menu-install-agent')).toBeNull();
      expect(screen.getByTestId('devices-page-add-menu-add-manual-asset')).toBeTruthy();
    } finally {
      permState.grants = new Set(['organizations:write', 'devices:write']);
    }
  });

  it('selecting "Add manual asset…" puts its dialog in the address', async () => {
    await mount([]);
    fireEvent.click(screen.getByTestId('devices-page-add-menu-trigger'));
    fireEvent.click(screen.getByTestId('devices-page-add-menu-add-manual-asset'));
    expect(window.location.hash).toBe('#add-manual-asset');
  });

  it('selecting "Install agent…" closes the menu, puts the install flow in the address and opens it', async () => {
    await mount([]);
    fireEvent.click(screen.getByTestId('devices-page-add-menu-trigger'));
    fireEvent.click(screen.getByTestId('devices-page-add-menu-install-agent'));
    expect(window.location.hash).toBe('#add-device');
    expect(screen.queryByRole('menu')).toBeNull();
    expect(screen.getByTestId('add-device-modal-stub')).toBeInTheDocument();
  });
});

describe('preview port: empty state handed to the new list (#9036)', () => {
  it('offers the add menu inside the list\'s empty state, and Install agent opens the install flow', async () => {
    await mount([]);
    const empty = within(screen.getByTestId('stub-empty-state'));
    expect(empty.getByTestId('devices-list-v2-empty')).toBeInTheDocument();
    expect(screen.queryByTestId('add-device-modal-stub')).toBeNull();
    fireEvent.click(empty.getByTestId('devices-list-v2-empty-add-menu-trigger'));
    fireEvent.click(screen.getByTestId('devices-list-v2-empty-add-menu-install-agent'));
    expect(screen.getByTestId('add-device-modal-stub')).toBeInTheDocument();
  });

  it('"Add network asset…" in the empty state sets the hash', async () => {
    window.location.hash = '';
    await mount([]);
    const empty = within(screen.getByTestId('stub-empty-state'));
    fireEvent.click(empty.getByTestId('devices-list-v2-empty-add-menu-trigger'));
    fireEvent.click(screen.getByTestId('devices-list-v2-empty-add-menu-network-asset'));
    expect(window.location.hash).toBe('#add-network-asset');
  });

  it('hides Install agent in the empty state for a role that cannot mint enrollment keys', async () => {
    permState.grants = new Set(['devices:write']);
    try {
      await mount([]);
      const empty = within(screen.getByTestId('stub-empty-state'));
      fireEvent.click(empty.getByTestId('devices-list-v2-empty-add-menu-trigger'));
      expect(screen.queryByTestId('devices-list-v2-empty-add-menu-install-agent')).toBeNull();
      expect(screen.getByTestId('devices-list-v2-empty-add-menu-add-manual-asset')).toBeInTheDocument();
    } finally {
      permState.grants = new Set(['organizations:write', 'devices:write']);
    }
  });

  it('offers no Add menu in the empty state to a read-only user (#14309)', async () => {
    permState.grants = new Set(['devices:read']);
    try {
      await mount([]);
      const empty = within(screen.getByTestId('stub-empty-state'));
      expect(empty.getByTestId('devices-list-v2-empty')).toBeInTheDocument();
      expect(empty.queryByTestId('devices-list-v2-empty-add-menu-trigger')).toBeNull();
    } finally {
      permState.grants = new Set(['organizations:write', 'devices:write']);
    }
  });

  it('keeps the list mounted with no fleet-empty onboarding card or old filter toolbar when nothing is listed', async () => {
    await mount([]);
    expect(screen.getByTestId('device-list-v2-stub')).toBeInTheDocument();
    expect(screen.queryByTestId('devices-empty-fleet')).toBeNull();
    expect(screen.queryByTestId('devices-empty-org')).toBeNull();
    expect(screen.queryByTestId('device-filter-toolbar-stub')).toBeNull();
  });
});

describe('preview port: page chrome (#9035)', () => {
  it('names the fleet scope inside the heading', async () => {
    await mount(fleet());
    const heading = screen.getByTestId('devices-heading');
    expect(heading).toHaveTextContent('Devices & Assets');
    expect(screen.getByTestId('devices-heading-scope')).toHaveTextContent('All organizations');
    expect(heading).toContainElement(screen.getByTestId('devices-heading-scope'));
  });

  it('names the working org inside the heading', async () => {
    Object.assign(orgStoreState, { currentOrgId: 'org-1', allOrgs: false, organizations: [{ id: 'org-1', name: 'Acme Dental' }] });
    try {
      await mount(fleet());
      expect(screen.getByTestId('devices-heading-scope')).toHaveTextContent('Acme Dental');
    } finally {
      Object.assign(orgStoreState, { currentOrgId: null, allOrgs: true, organizations: [] });
    }
  });

  it('hands the list/grid toggle to the list toolbar', async () => {
    await mount(fleet());
    expect(within(screen.getByTestId('stub-toolbar-end')).getByLabelText('Grid view')).toBeInTheDocument();
  });
});

// #13204: the page's bulk confirm (which also serves a single row of the new
// list) carries the "Don't suspend BitLocker this time" box for Reboot and
// Reboot in safe mode when the restart reaches a Windows device, or a device
// whose OS the list has not reported.
describe('preview port: "Don\'t suspend BitLocker this time" on the bulk confirm (#13204)', () => {
  const box = () => screen.queryByTestId('restart-bitlocker-none') as HTMLInputElement | null;
  const ok = () => vi.mocked(sendBulkCommand).mockResolvedValue({ commands: [{}], failed: [], skipped: [] } as never);

  const sent = () => vi.mocked(deviceActions.sendDeviceCommand).mockResolvedValue({ delivery: 'delivered' } as never);

  it('safe mode on a Windows row: box unticked; ticked, the request carries bitLockerChoice none', async () => {
    sent();
    await mount(fleet());
    await bulk('reboot-safe-mode', [alpha()]);
    await screen.findByTestId('confirm-device-action');
    expect(box()!.checked).toBe(false);
    fireEvent.click(box()!);
    fireEvent.click(screen.getByTestId('confirm-device-action'));
    await waitFor(() =>
      expect(deviceActions.sendDeviceCommand).toHaveBeenCalledWith(DEV_1, 'reboot_safe_mode', undefined, { bitLockerChoice: 'none' }),
    );
  });

  it('unticked, safe mode is sent exactly as before', async () => {
    sent();
    await mount(fleet());
    await bulk('reboot-safe-mode', [alpha()]);
    fireEvent.click(await screen.findByTestId('confirm-device-action'));
    await waitFor(() => expect(deviceActions.sendDeviceCommand).toHaveBeenCalledTimes(1));
    expect(vi.mocked(deviceActions.sendDeviceCommand).mock.calls[0]).toEqual([DEV_1, 'reboot_safe_mode']);
  });

  it('a mixed selection with one Windows row shows the box', async () => {
    const rows = [alpha(), beta({ os: 'macos' }), gamma({ os: 'linux' })];
    await mount(rows);
    await bulk('reboot', rows);
    await screen.findByTestId('confirm-bulk-command');
    expect(box()).not.toBeNull();
  });

  it('an all-macOS and Linux selection gets no box', async () => {
    const rows = [alpha({ os: 'macos' }), beta({ os: 'linux' })];
    await mount(rows);
    await bulk('reboot', rows);
    await screen.findByTestId('confirm-bulk-command');
    expect(box()).toBeNull();
  });

  it('a row whose OS is not reported yet counts as possibly Windows', async () => {
    const rows = [alpha({ os: 'macos' }), beta({ os: null })];
    await mount(rows);
    await bulk('reboot', rows);
    await screen.findByTestId('confirm-bulk-command');
    expect(box()).not.toBeNull();
  });

  it('one ticked device that is not online: the question says that the shutdown is queued', async () => {
    const away = alpha({ status: 'offline' });
    await mount([away]);
    await bulk('shutdown', [away]);
    await screen.findByTestId('confirm-device-action');
    expect(screen.getByRole('dialog')).toHaveTextContent('shut down host-alpha?');
    expect(screen.getByRole('dialog')).toHaveTextContent('The device is not online: the command is queued and runs when the device checks in again.');
  });

  it('Shutdown and Lock get no box', async () => {
    await mount(fleet());
    await bulk('shutdown', [alpha(), beta()]);
    await screen.findByTestId('confirm-bulk-command');
    expect(box()).toBeNull();
  });

  it('after a ticked bulk confirm, the next bulk reboot starts unticked and sends no choice', async () => {
    ok();
    await mount([alpha(), beta()]);
    await bulk('reboot', [alpha(), beta()]);
    await screen.findByTestId('confirm-bulk-command');
    fireEvent.click(box()!);
    fireEvent.click(screen.getByTestId('confirm-bulk-command'));
    await waitFor(() => expect(sendBulkCommand).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByTestId('confirm-bulk-command')).toBeNull());

    await bulk('reboot', [alpha(), beta()]);
    await screen.findByTestId('confirm-bulk-command');
    expect(box()!.checked).toBe(false);
    fireEvent.click(screen.getByTestId('confirm-bulk-command'));
    await waitFor(() => expect(sendBulkCommand).toHaveBeenCalledTimes(2));
    expect(vi.mocked(sendBulkCommand).mock.calls[1]).toEqual([[DEV_1, DEV_2], 'reboot']);
  });

  it('bulk Wake has no box', async () => {
    vi.mocked(deviceActions.requestBulkWakeCommand).mockResolvedValue(jsonResponse({ succeeded: [], failed: [] }));
    await mount([alpha({ status: 'offline' }), beta({ status: 'offline' })]);
    await bulk('wake', [alpha({ status: 'offline' }), beta({ status: 'offline' })]);
    await screen.findByTestId('confirm-bulk-command');
    expect(box()).toBeNull();
  });

  // The grid card's single-device confirm (confirm-device-action) carries the same box.
  describe('single device (grid card confirm)', () => {
    const sendOne = () => vi.mocked(deviceActions.sendDeviceCommand).mockResolvedValue({ delivery: 'delivered' } as never);

    it('a Windows card shows the box unticked; ticked, the reboot carries bitLockerChoice none', async () => {
      sendOne();
      await mount([alpha()], { grid: true });
      fireEvent.click(await screen.findByTestId(`card-reboot-${DEV_1}`));
      await screen.findByTestId('confirm-device-action');
      expect(box()!.checked).toBe(false);
      fireEvent.click(box()!);
      fireEvent.click(screen.getByTestId('confirm-device-action'));
      await waitFor(() => expect(deviceActions.sendDeviceCommand).toHaveBeenCalledTimes(1));
      expect(deviceActions.sendDeviceCommand).toHaveBeenCalledWith(DEV_1, 'reboot', undefined, { bitLockerChoice: 'none' });
    });

    it('unticked, the reboot is sent exactly as before', async () => {
      sendOne();
      await mount([alpha()], { grid: true });
      fireEvent.click(await screen.findByTestId(`card-reboot-${DEV_1}`));
      fireEvent.click(await screen.findByTestId('confirm-device-action'));
      await waitFor(() => expect(deviceActions.sendDeviceCommand).toHaveBeenCalledTimes(1));
      expect(vi.mocked(deviceActions.sendDeviceCommand).mock.calls[0]).toEqual([DEV_1, 'reboot']);
    });

    it('a macOS card gets no box', async () => {
      await mount([alpha({ os: 'macos' })], { grid: true });
      fireEvent.click(await screen.findByTestId(`card-reboot-${DEV_1}`));
      await screen.findByTestId('confirm-device-action');
      expect(box()).toBeNull();
    });

    it('after a ticked confirm, the next device\'s dialog starts unticked and sends no choice', async () => {
      sendOne();
      await mount([alpha(), beta()], { grid: true });
      fireEvent.click(await screen.findByTestId(`card-reboot-${DEV_1}`));
      await screen.findByTestId('confirm-device-action');
      fireEvent.click(box()!);
      fireEvent.click(screen.getByTestId('confirm-device-action'));
      await waitFor(() => expect(deviceActions.sendDeviceCommand).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(screen.queryByTestId('confirm-device-action')).toBeNull());

      fireEvent.click(await screen.findByTestId(`card-reboot-${DEV_2}`));
      await screen.findByTestId('confirm-device-action');
      expect(box()!.checked).toBe(false);
      fireEvent.click(screen.getByTestId('confirm-device-action'));
      await waitFor(() => expect(deviceActions.sendDeviceCommand).toHaveBeenCalledTimes(2));
      expect(vi.mocked(deviceActions.sendDeviceCommand).mock.calls[1]).toEqual([DEV_2, 'reboot']);
    });

    it('a ticked then cancelled dialog reopens unticked', async () => {
      await mount([alpha()], { grid: true });
      fireEvent.click(await screen.findByTestId(`card-reboot-${DEV_1}`));
      await screen.findByTestId('confirm-device-action');
      fireEvent.click(box()!);
      fireEvent.click(screen.getByRole('button', { name: /cancel/i }));
      await waitFor(() => expect(screen.queryByTestId('confirm-device-action')).toBeNull());

      fireEvent.click(await screen.findByTestId(`card-reboot-${DEV_1}`));
      await screen.findByTestId('confirm-device-action');
      expect(box()!.checked).toBe(false);
    });
  });
});

// #14905: the row menu, the grid card and the bulk action say the same as the
// device page before they queue a reboot for a device that is not online.
describe('a reboot that waits for a device', () => {
  const PLACE = "you can cancel it under Queued actions on the device's Overview tab.";
  const WAITS = `is not online. The reboot is queued and runs when the device checks in again. Until then, ${PLACE} If the device stays away too long, the reboot does not run.`;
  const WHERE = `Until then, ${PLACE} If a device stays away too long, its reboot does not run.`;
  const offline = { status: 'offline' } as const;
  const dialog = () => screen.getByRole('dialog');
  const live = (type: string, deviceId: string) => act(() => stream.onEvent({ type, payload: { deviceId } }));

  it('from the grid card: the waiting question, and the same request', async () => {
    vi.mocked(deviceActions.sendDeviceCommand).mockResolvedValue({ delivery: 'queued_offline', deliverBy: null } as never);
    await mount([alpha(offline)], { grid: true });
    fireEvent.click(await screen.findByTestId(`card-reboot-${DEV_1}`));
    expect(dialog()).toHaveTextContent(`host-alpha ${WAITS}`);
    expect(screen.getByTestId('confirm-device-action')).toHaveTextContent('Reboot when online');
    fireEvent.click(screen.getByTestId('confirm-device-action'));
    await waitFor(() => expect(deviceActions.sendDeviceCommand).toHaveBeenCalledWith(DEV_1, 'reboot'));
  });

  it('from the grid card: the normal question for a device that is online', async () => {
    await mount([alpha()], { grid: true });
    fireEvent.click(await screen.findByTestId(`card-reboot-${DEV_1}`));
    expect(dialog()).toHaveTextContent('Are you sure you want to reboot host-alpha?');
    expect(dialog()).not.toHaveTextContent('is not online');
  });

  /** The rows the list read, and the action on them. */
  const reboot = async (rows: DeviceSummary[], action = 'reboot') => {
    await mount(rows);
    await bulk(action, rows);
  };

  it('from the row menu: the waiting question, and the same request', async () => {
    vi.mocked(deviceActions.sendDeviceCommand).mockResolvedValue({ delivery: 'queued_offline', deliverBy: null } as never);
    await reboot([beta(offline)]);
    expect(dialog()).toHaveTextContent(`host-beta ${WAITS}`);
    expect(screen.getByTestId('confirm-device-action')).toHaveTextContent('Reboot when online');
    fireEvent.click(screen.getByTestId('confirm-device-action'));
    await waitFor(() => expect(deviceActions.sendDeviceCommand).toHaveBeenCalledWith(DEV_2, 'reboot'));
  });

  it('in a mixed selection: how many wait', async () => {
    await reboot([alpha(), beta(offline), gamma(offline)]);
    expect(dialog()).toHaveTextContent('1 online now · 2 queued for next check-in.');
    expect(dialog()).toHaveTextContent(
      `2 devices are not online. The reboot of each is queued and runs when that device checks in again. ${WHERE}`,
    );
    expect(screen.getByTestId('confirm-bulk-command')).toHaveTextContent(/^Reboot$/);
  });

  it('in a mixed selection of which one waits', async () => {
    await reboot([alpha(), beta(offline)]);
    expect(dialog()).toHaveTextContent(`1 device is not online. Its reboot is queued and runs when the device checks in again. ${WHERE}`);
  });

  it('says nothing about waiting when every device is online, or for another action', async () => {
    await reboot([alpha(), beta()]);
    expect(dialog()).toHaveTextContent('2 online now · 0 queued for next check-in.');
    expect(dialog()).not.toHaveTextContent('not online');
    cleanup();
    await reboot([alpha(), beta(offline)], 'reboot-safe-mode');
    expect(dialog()).not.toHaveTextContent('not online');
  });

  const seen = () => ({ status: 'maintenance', lastSeenAt: new Date().toISOString() }) as Partial<DeviceSummary>;

  it('does not promise "now" to a connected device in maintenance: the server queues it', async () => {
    await reboot([alpha(seen()), beta(offline), gamma()]);
    expect(dialog()).toHaveTextContent('1 online now · 2 queued for next check-in.');
    expect(dialog()).toHaveTextContent('1 device is in maintenance and gets the reboot at its next check-in.');
    expect(dialog()).toHaveTextContent('1 device is not online.');
  });

  it('says it of one device in maintenance as its own page does', async () => {
    await reboot([alpha(seen())]);
    expect(dialog()).toHaveTextContent('The device is in maintenance: the reboot is queued and runs at its next check-in.');
    expect(dialog()).not.toHaveTextContent('not online');
    expect(screen.getByTestId('confirm-device-action')).toHaveTextContent(/^Reboot$/);
  });

  it('says how many of the waiting devices are quarantined', async () => {
    const quarantined = { status: 'quarantined' } as Partial<DeviceSummary>;
    await reboot([alpha(), beta(offline), gamma(quarantined)]);
    expect(dialog()).toHaveTextContent('2 devices are not online.');
    expect(dialog()).toHaveTextContent('1 device is quarantined: its reboot runs only after somebody approves the device.');
    cleanup();
    await reboot([gamma(quarantined)]);
    expect(dialog()).toHaveTextContent('host-gamma is quarantined. The reboot is queued and runs only after somebody approves the device');
    live('device.offline', DEV_3);
    expect(dialog()).toHaveTextContent('host-gamma is quarantined.');
  });

  it('does not promise "now" to a device that is updating when it connects again', async () => {
    await reboot([alpha({ status: 'updating' } as Partial<DeviceSummary>)]);
    live('device.online', DEV_1);
    expect(dialog()).toHaveTextContent(`host-alpha ${WAITS}`);
  });

  // The server refuses a second one: it would restart the device twice.
  describe('while one is already waiting', () => {
    const pending = (deviceId: string) => ({ deviceId, code: 'ALREADY_PENDING', commandId: 'cmd-waiting' });
    const answer = (sent: number, skipped: string[], failed: unknown[] = []) => vi.mocked(sendBulkCommand).mockResolvedValue({
      commands: Array.from({ length: sent }, () => ({})), failed, skipped: skipped.map(pending),
    } as never);
    const confirm = async () => {
      fireEvent.click(screen.getByTestId('confirm-bulk-command'));
      await waitFor(() => expect(toasts()).toHaveLength(1));
      return toasts()[0];
    };

    it('the grid card says so, and where to cancel it', async () => {
      vi.mocked(deviceActions.sendDeviceCommand).mockRejectedValue(
        new deviceActions.DeviceActionError('A reboot is already waiting for this device', 409, 'ALREADY_PENDING'),
      );
      await mount([alpha(offline)], { grid: true });
      fireEvent.click(await screen.findByTestId(`card-reboot-${DEV_1}`));
      fireEvent.click(screen.getByTestId('confirm-device-action'));
      await waitFor(() => expect(toasts()).toEqual([
        { type: 'warning', message: `A reboot is already waiting for host-alpha. You can cancel it under Queued actions on the device's Overview tab.` },
      ]));
    });

    it('the row menu says so for its device', async () => {
      vi.mocked(deviceActions.sendDeviceCommand).mockRejectedValue(
        new deviceActions.DeviceActionError('A reboot is already waiting for this device', 409, 'ALREADY_PENDING'),
      );
      await reboot([beta(offline)]);
      fireEvent.click(screen.getByTestId('confirm-device-action'));
      await waitFor(() => expect(toasts()).toHaveLength(1));
      expect(toasts()[0]).toEqual({
        type: 'warning',
        message: `A reboot is already waiting for host-beta. You can cancel it under Queued actions on the device's Overview tab.`,
      });
    });

    it('the bulk action counts them apart from the sent and the failed ones', async () => {
      answer(1, [DEV_2, DEV_3]);
      await reboot([alpha(), beta(offline), gamma(offline)]);
      expect(await confirm()).toEqual({
        type: 'success',
        message: `Reboot sent to 1 device. A reboot is already waiting for 2 devices; you can cancel each under Queued actions on that device's Overview tab.`,
      });
      cleanup();
      vi.mocked(showToast).mockClear();
      answer(1, [DEV_2], [{ deviceId: DEV_3, code: 'DECOMMISSIONED', message: 'x' }]);
      await reboot([alpha(), beta(offline), gamma(offline)]);
      const toast = await confirm();
      expect(toast.type).toBe('error');
      expect(toast.message).toContain('1 failed');
      expect(toast.message).toContain('A reboot is already waiting for 1 device; ');
    });

    it('the bulk action does not call it a success when none was sent', async () => {
      answer(0, [DEV_2, DEV_3]);
      await reboot([beta(offline), gamma(offline)]);
      const toast = await confirm();
      expect(toast.type).toBe('warning');
      expect(toast.message).toMatch(/^A reboot is already waiting for 2 devices;/);
    });
  });

  it('keeps a device in maintenance connected for as long as nothing says that it left', async () => {
    const readAt = Date.now();
    const rows = [alpha({ status: 'maintenance', lastSeenAt: new Date(readAt).toISOString() } as Partial<DeviceSummary>)];
    await mount(rows);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(readAt + 6 * 60_000);
    try {
      await bulk('reboot', rows);
      expect(dialog()).toHaveTextContent('The device is in maintenance: the reboot is queued and runs at its next check-in.');
      live('device.offline', DEV_1);
      expect(dialog()).toHaveTextContent(`host-alpha ${WAITS}`);
    } finally {
      clock.mockRestore();
    }
  });

  it('counts a device that was removed meanwhile neither as online nor as waiting', async () => {
    await reboot([alpha(), beta(offline), gamma()]);
    act(() => listView.props!.onRowsLoaded!([gamma({ status: 'decommissioned' })]));
    expect(dialog()).toHaveTextContent('1 online now · 1 queued for next check-in.');
  });

  it('follows the status while the question of the grid card is open', async () => {
    await mount([alpha(offline)], { grid: true });
    fireEvent.click(await screen.findByTestId(`card-reboot-${DEV_1}`));
    expect(dialog()).toHaveTextContent(WAITS);
    live('device.online', DEV_1);
    expect(dialog()).toHaveTextContent('Are you sure you want to reboot host-alpha?');
    live('device.offline', DEV_1);
    expect(dialog()).toHaveTextContent(WAITS);
  });

  it('follows the status while the bulk question is open, and when the rows are read again', async () => {
    await reboot(fleet());
    live('device.offline', DEV_2);
    expect(dialog()).toHaveTextContent('2 online now · 1 queued for next check-in.');
    act(() => listView.props!.onRowsLoaded!([alpha(offline), beta(offline), gamma()]));
    expect(dialog()).toHaveTextContent('2 devices are not online.');
  });

  it('knows a change that came before the question was asked', async () => {
    await mount(fleet());
    live('device.offline', DEV_1);
    // The list hands over the row as it was read.
    await bulk('reboot', [alpha()]);
    expect(dialog()).toHaveTextContent(`host-alpha ${WAITS}`);
  });
});
