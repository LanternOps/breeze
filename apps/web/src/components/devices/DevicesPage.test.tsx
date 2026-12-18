import '@/lib/i18n';

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import DevicesPage from './DevicesPage';
import { DEFAULT_VISIBLE_COLUMNS, writeColumnVisibility } from './columnVisibility';
import { fetchWithAuth } from '../../stores/auth';
import { fetchAllDevices, fetchAllNetworkDevices, fetchAllManualAssets } from '../../lib/devicesFetch';
import { navigateTo } from '@/lib/navigation';
import { applyOrgSwitch } from '@/lib/orgSwitch';

// Feature flags are evaluated at module load, so expose a mutable holder we can
// flip per-test. Default the network arm ON here since most #1322 cases below
// exercise the network behaviour; the dedicated flag-off case sets it false.
const flagState = vi.hoisted(() => ({
  ENABLE_NETWORK_DEVICES_IN_LIST: true,
  ENABLE_ENDPOINT_AV_FEATURES: false,
}));
// The old list (`#list=classic`, kept for one release by #13852 W3a4): these
// cases drive it. W3b removes the old list and ports or drops them.
vi.mock('./list/classicList', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./list/classicList')>()),
  useClassicDeviceList: () => ({ classic: true, showClassic: () => {}, showNew: () => {} }),
}));

vi.mock('@/lib/featureFlags', () => flagState);

// ---------------------------------------------------------------------------
// Mocks — keep DevicesPage's own logic (including the real useAdvancedFilterIds
// hook) live; stub network, side-effectful children, and the filter-URL state.
// ---------------------------------------------------------------------------

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  handleSessionExpired: vi.fn(),
}));

// #7217 — "Install agent…" is offered only to a role that can mint enrollment
// keys (organizations:write). Mutable so a case can drop the grant.
const permState = vi.hoisted(() => ({ grants: new Set<string>(['organizations:write', 'devices:write']) }));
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

vi.mock('../../hooks/useEventStream', () => ({
  useEventStream: () => ({ subscribe: vi.fn() }),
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
vi.mock('../filters/DeviceFilterBar', () => ({ DeviceFilterBar: () => null }));
vi.mock('./DeviceFilterToolbar', () => ({
  DeviceFilterToolbar: ({ deviceClass }: { deviceClass?: string }) => (
    <div data-testid="device-filter-toolbar-stub" data-device-class={deviceClass ?? ''} />
  ),
}));
vi.mock('../shared/ProgressBar', () => ({ default: () => null }));

// DeviceCard stub renders the hostname so the grid contents are assertable, and
// re-emits reboot + decommission so the GRID path through handleDeviceAction is
// covered too — the real DeviceCard's kebab emits both via the same
// `onAction?.(...)` calls, and the #3698/#4009 gate lives on the shared handler,
// so both surfaces inherit it.
vi.mock('./DeviceCard', () => ({
  default: ({ device, onAction }: { device: { id: string; hostname: string }; onAction?: (action: string, device: unknown) => void }) => (
    <div data-testid={`device-card-${device.id}`}>
      {device.hostname}
      {/* No text content on purpose: sibling tests assert the card's exact
          textContent equals the hostname. */}
      <button
        type="button"
        aria-label="card reboot"
        data-testid={`card-reboot-${device.id}`}
        onClick={() => onAction?.('reboot', device)}
      />
      <button
        type="button"
        aria-label="card decommission"
        data-testid={`card-decommission-${device.id}`}
        onClick={() => onAction?.('decommission', device)}
      />
      {/* The two non-confirm-gated kebab actions, so the #4014 network guard
          can be proven for an action that does NOT pass through the #4009
          confirm dialog — a guard that only held for confirm-gated actions
          would look green here while leaving run-script and settings open. */}
      <button
        type="button"
        aria-label="card run script"
        data-testid={`card-run-script-${device.id}`}
        onClick={() => onAction?.('run-script', device)}
      />
      <button
        type="button"
        aria-label="card edit details"
        data-testid={`card-edit-details-${device.id}`}
        onClick={() => onAction?.('edit-details', device)}
      />
    </div>
  ),
}));

// DeviceList stub exposes which id set it was handed, and re-emits a bulk
// action over the FULL device array it was given (mirroring the real
// DeviceList, which hands the unfiltered selection to onBulkAction). Tests use
// the per-action buttons to drive DevicesPage.handleBulkAction directly.
type StubDevice = { disks?: unknown[]; id: string; deviceClass?: string; hostname?: string; displayName?: string; watchdogVersion?: string | null; status?: string; wanIp?: string | null; lanIp?: string | null; hardwareHealth?: string | null; hardwareHealthSummary?: Record<string, number> | null; reliabilityProvisional?: boolean };
vi.mock('./DeviceList', () => ({
  default: ({ devices, serverFilterIds, onBulkAction, onAction, onSelect, onShowDecommissioned, onHideDecommissioned, includeDecommissioned, headerActions, onClearFilters, sortInHash, onWarrantyRequiredChange, onDiskUsageColumnVisibilityChange }: { onWarrantyRequiredChange?: (required: boolean) => void; onDiskUsageColumnVisibilityChange?: (visible: boolean) => void; devices: StubDevice[]; serverFilterIds?: Set<string> | null; onBulkAction?: (action: string, devices: StubDevice[]) => void; onAction?: (action: string, device: StubDevice) => void; onSelect?: (device: StubDevice) => void; onShowDecommissioned?: () => void; onHideDecommissioned?: () => void; includeDecommissioned?: boolean; headerActions?: React.ReactNode; onClearFilters?: () => void; sortInHash?: boolean }) => (
    <div
      data-testid="device-list"
      data-device-count={devices.length}
      data-include-decommissioned={includeDecommissioned ? 'true' : 'false'}
      data-sort-in-hash={sortInHash ? 'true' : 'false'}
      data-can-hide-decommissioned={onHideDecommissioned ? 'true' : 'false'}
      data-filter-ids={serverFilterIds ? [...serverFilterIds].sort().join(',') : ''}
      data-disks={JSON.stringify(devices.map(d => d.disks))}
      data-hostnames={devices.map(d => d.hostname ?? '').join(',')}
      data-display-names={devices.map(d => d.displayName ?? '').join(',')}
      data-watchdog-versions={devices.map(d => d.watchdogVersion ?? '').join(',')}
      data-wan-ips={devices.map(d => d.wanIp ?? '').join(',')}
      data-lan-ips={devices.map(d => d.lanIp ?? '').join(',')}
      data-hardware-health={devices.map(d => d.hardwareHealth ?? '').join(',')}
      data-reliability-provisional={devices.map(d => String(d.reliabilityProvisional)).join(',')}
      data-hardware-summary={JSON.stringify(devices.map(d => d.hardwareHealthSummary ?? null))}
    >
      <button data-testid="stub-show-warranty" onClick={() => onWarrantyRequiredChange?.(true)}>Show warranty</button>
      <button data-testid="stub-hide-warranty" onClick={() => onWarrantyRequiredChange?.(false)}>Hide warranty</button>
      <button data-testid="stub-show-disk-usage" onClick={() => onDiskUsageColumnVisibilityChange?.(true)}>Show disk usage</button>
      <button data-testid="stub-hide-disk-usage" onClick={() => onDiskUsageColumnVisibilityChange?.(false)}>Hide disk usage</button>
      {/* #9035: the page hands its list/grid toggle to the table header strip. */}
      <div data-testid="device-list-header-actions">{headerActions}</div>
      {onClearFilters && (
        <button type="button" data-testid="stub-clear-filters" onClick={() => onClearFilters()}>
          clear filters
        </button>
      )}
      {['maintenance-on', 'maintenance-off', 'decommission', 'reboot', 'run-script', 'link-vm-host', 'link-multiboot', 'wake', 'deploy-software', 'compare', 'restore', 'permanent-delete'].map(action => (
        <button
          key={action}
          type="button"
          data-testid={`bulk-${action}`}
          onClick={() => onBulkAction?.(action, devices)}
        >
          {action}
        </button>
      ))}
      {devices.map(d => (
        <button
          key={`select-${d.id}`}
          type="button"
          data-testid={`select-${d.id}`}
          onClick={() => onSelect?.(d)}
        >
          select {d.id}
        </button>
      ))}
      {/* Drives DevicesPage.handleDeviceAction for ONE device — the row-menu /
          grid-card path, as opposed to the bulk buttons above. The real row
          kebab emits the same three via `onAction?.(...)` from DeviceList's
          actions cell. The decommission/restore buttons are deliberately
          text-free so they cannot collide with the sibling getByText assertions
          that match on the word "decommissioned".

          Status is NOT modelled here: in the real menus `restore` renders only
          for a decommissioned device and `decommission` only for one that is
          not, so this stub proves handleDeviceAction's dispatch, never that the
          two are mutually exclusive on screen. That conditional belongs to
          DeviceList/DeviceCard's own suites. */}
      {devices.map(d => (
        <button key={`row-wake-${d.id}`} data-testid={`row-wake-${d.id}`} onClick={() => onAction?.('wake', d)} />
      ))}
      {devices.map(d => (
        <button
          key={`row-reboot-${d.id}`}
          type="button"
          data-testid={`row-reboot-${d.id}`}
          onClick={() => onAction?.('reboot', d)}
        >
          row reboot {d.id}
        </button>
      ))}
      {devices.map(d => (
        <button
          key={`row-decommission-${d.id}`}
          type="button"
          aria-label={`row decommission ${d.id}`}
          data-testid={`row-decommission-${d.id}`}
          onClick={() => onAction?.('decommission', d)}
        />
      ))}
      {devices.map(d => (
        <button
          key={`row-restore-${d.id}`}
          type="button"
          aria-label={`row restore ${d.id}`}
          data-testid={`row-restore-${d.id}`}
          onClick={() => onAction?.('restore', d)}
        />
      ))}
      {devices.map(d => (
        <button
          key={`row-permanent-delete-${d.id}`}
          type="button"
          aria-label={`row permanent delete ${d.id}`}
          data-testid={`row-permanent-delete-${d.id}`}
          onClick={() => onAction?.('permanent-delete', d)}
        />
      ))}
      {onShowDecommissioned && (
        <button
          type="button"
          data-testid="stub-show-decommissioned"
          onClick={() => onShowDecommissioned()}
        >
          show decommissioned
        </button>
      )}
      {onHideDecommissioned && (
        <button
          type="button"
          data-testid="stub-hide-decommissioned"
          onClick={() => onHideDecommissioned()}
        >
          hide decommissioned
        </button>
      )}
    </div>
  ),
}));

const DEV_1 = '11111111-1111-1111-1111-111111111111';
const DEV_2 = '22222222-2222-2222-2222-222222222222';
const DEV_3 = '33333333-3333-3333-3333-333333333333';

function rawDevice(id: string, hostname: string) {
  return {
    id,
    hostname,
    osType: 'windows',
    osVersion: '11',
    status: 'online',
    lastSeenAt: new Date().toISOString(),
    orgId: 'org-1',
    siteId: 'site-1',
    agentVersion: '0.68.0',
    tags: [],
  };
}

function jsonResponse(payload: unknown, status = 200) {
  return { ok: status < 400, status, json: async () => payload } as unknown as Response;
}

/** Device ids the page POSTed to the single-device restore route. */
function restoreCalls(): string[] {
  return vi.mocked(fetchWithAuth).mock.calls
    .filter(([url, init]) => /^\/devices\/[^/]+\/restore$/.test(String(url)) && init?.method === 'POST')
    .map(([url]) => String(url).split('/')[2]!);
}

// The page opens on Agent (#5874). Suites that exercise network rows in the
// merged list deep-link the All segment, exactly as a shared link would.
function openOnAllClasses() {
  history.replaceState(null, '', '/devices#deviceClass=all');
}

beforeEach(() => {
  vi.clearAllMocks();
  // No remembered segment leaks between tests (#5874).
  window.localStorage.clear();
  // Reset the network arm to ON; the flag-off case opts out explicitly.
  flagState.ENABLE_NETWORK_DEVICES_IN_LIST = true;

  vi.mocked(fetchAllDevices).mockResolvedValue({
    data: [rawDevice(DEV_1, 'host-alpha'), rawDevice(DEV_2, 'host-beta'), rawDevice(DEV_3, 'host-gamma')],
  } as never);

  // Network arm (#1322) defaults to empty so existing assertions over the
  // agent fleet are unaffected.
  vi.mocked(fetchAllNetworkDevices).mockResolvedValue({ data: [], total: 0, pagesWalked: 1 } as never);
  // Manual arm (#4622 W04) defaults to empty for the same reason.
  vi.mocked(fetchAllManualAssets).mockResolvedValue({ data: [], total: 0, pagesWalked: 1 } as never);

  vi.mocked(fetchWithAuth).mockImplementation(async (url: string) => {
    if (url.startsWith('/filters/preview')) {
      // Advanced filter matches only DEV_1 and DEV_3.
      return jsonResponse({
        data: { totalCount: 2, deviceIds: [DEV_1, DEV_3], evaluatedAt: new Date().toISOString() },
      });
    }
    return jsonResponse({ data: [] }); // /orgs, /orgs/sites, /device-groups
  });
});

describe('DevicesPage — disk inventory', () => {
  it('loads disks in the background when enabled and keeps enriched rows across column toggles', async () => {
    const disks = [{ mountPoint: '/', totalGb: 200, usedGb: 50, freeGb: 150, usedPercent: 25 }];
    render(<DevicesPage />);
    const list = await screen.findByTestId('device-list');
    expect(fetchAllDevices).toHaveBeenLastCalledWith(expect.objectContaining({ includeDisks: false }));
    const before = vi.mocked(fetchAllDevices).mock.calls.length;
    vi.mocked(fetchAllDevices).mockResolvedValueOnce({
      data: [{ ...rawDevice(DEV_1, 'host-alpha'), disks }, rawDevice(DEV_2, 'host-beta')],
      pagesWalked: 1,
    });
    fireEvent.click(screen.getByTestId('stub-show-disk-usage'));
    await waitFor(() => {
      expect(screen.getByTestId('device-list').getAttribute('data-disks')).toBe(JSON.stringify([disks, []]));
    });
    expect(screen.getByTestId('device-list')).toBe(list);
    expect(fetchAllDevices).toHaveBeenLastCalledWith(expect.objectContaining({ includeDisks: true }));
    fireEvent.click(screen.getByTestId('stub-hide-disk-usage'));
    fireEvent.click(screen.getByTestId('stub-show-disk-usage'));
    expect(fetchAllDevices).toHaveBeenCalledTimes(before + 1);
  });

  it('requests disks on the first walk when the column was remembered', async () => {
    writeColumnVisibility([...DEFAULT_VISIBLE_COLUMNS, 'diskUsage']);
    render(<DevicesPage />);
    await screen.findByTestId('device-list');
    expect(fetchAllDevices).toHaveBeenNthCalledWith(1, expect.objectContaining({ includeDisks: true }));
  });
});

describe('DevicesPage — optional warranty loading', () => {
  it('skips warranty by default, then reloads when the column is enabled', async () => {
    render(<DevicesPage />);
    await screen.findByTestId('device-list');
    expect(fetchAllDevices).toHaveBeenLastCalledWith(expect.objectContaining({ includeWarranty: false }));
    fireEvent.click(screen.getByTestId('stub-show-warranty'));
    await waitFor(() => expect(fetchAllDevices).toHaveBeenLastCalledWith(expect.objectContaining({ includeWarranty: true })));
  });

  it('reloads in the background and never over an off toggle (review of #9863)', async () => {
    render(<DevicesPage />);
    await screen.findByTestId('device-list');
    const before = vi.mocked(fetchAllDevices).mock.calls.length;
    fireEvent.click(screen.getByTestId('stub-show-warranty'));
    await waitFor(() => expect(vi.mocked(fetchAllDevices).mock.calls.length).toBe(before + 1));
    // The list stays mounted: a foreground reload would unmount it (spinner) and drop selection/page state.
    expect(screen.getByTestId('device-list')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('stub-hide-warranty'));
    fireEvent.click(screen.getByTestId('stub-show-warranty'));
    await new Promise(r => setTimeout(r, 50));
    // Rows already carry warranty data; hiding and re-showing the column is not a reload.
    expect(vi.mocked(fetchAllDevices).mock.calls.length).toBe(before + 1);
  });

  it('requests warranty on the first walk when the column was remembered', async () => {
    writeColumnVisibility([...DEFAULT_VISIBLE_COLUMNS, 'warranty']);
    render(<DevicesPage />);
    await screen.findByTestId('device-list');
    expect(fetchAllDevices).toHaveBeenNthCalledWith(1, expect.objectContaining({ includeWarranty: true }));
  });
});

describe('DevicesPage — Save as group list state (#13184 W3b)', () => {
  // New group and Save as group open the shared group dialog inside the
  // toolbar; the page hands it the device class so the dialog can say the
  // class is not saved with the group.
  it('passes the list device class to the toolbar', async () => {
    render(<DevicesPage />);

    expect(await screen.findByTestId('device-filter-toolbar-stub')).toHaveAttribute('data-device-class', 'all');
  });
});

describe('DevicesPage — advanced filter applies to BOTH views', () => {
  it('passes displayName through to DeviceList without replacing hostname', async () => {
    vi.mocked(fetchAllDevices).mockResolvedValue({
      data: [{ ...rawDevice(DEV_1, 'host-alpha'), displayName: 'Reception Laptop' }],
    } as never);

    render(<DevicesPage />);

    const list = await screen.findByTestId('device-list');
    expect(list.getAttribute('data-hostnames')).toContain('host-alpha');
    expect(list.getAttribute('data-display-names')).toContain('Reception Laptop');
  });

  it('maps reliabilityProvisional from the API row onto the Device (strict boolean)', async () => {
    vi.mocked(fetchAllDevices).mockResolvedValue({
      data: [
        { ...rawDevice(DEV_1, 'host-alpha'), reliabilityProvisional: true },
        { ...rawDevice(DEV_2, 'host-beta') },
      ],
    } as never);

    render(<DevicesPage />);

    const list = await screen.findByTestId('device-list');
    expect(list.getAttribute('data-reliability-provisional')).toBe('true,false');
  });

  it('grid view renders only the devices matching the advanced filter (not the raw list)', async () => {
    render(<DevicesPage />);

    // Wait for initial load, then switch to grid view.
    const gridButton = await screen.findByLabelText('Grid view');
    fireEvent.click(gridButton);

    // Filter resolution is async — wait for the excluded card to disappear.
    await waitFor(() => {
      expect(screen.queryByTestId(`device-card-${DEV_2}`)).toBeNull();
    });

    expect(screen.getByTestId(`device-card-${DEV_1}`).textContent).toBe('host-alpha');
    expect(screen.getByTestId(`device-card-${DEV_3}`).textContent).toBe('host-gamma');

    // The preview request must be the uncapped idsOnly form.
    const previewCall = vi.mocked(fetchWithAuth).mock.calls.find(([url]) => String(url).startsWith('/filters/preview'));
    expect(previewCall).toBeDefined();
    const body = JSON.parse(previewCall![1]?.body as string);
    expect(body.idsOnly).toBe(true);
    expect(body.limit).toBeUndefined();
  });

  it('list view receives the same resolved id set via serverFilterIds', async () => {
    render(<DevicesPage />);

    const list = await screen.findByTestId('device-list');
    await waitFor(() => {
      expect(list.getAttribute('data-filter-ids')).toBe([DEV_1, DEV_3].sort().join(','));
    });
    // Full device array still flows in; DeviceList combines it with the id set.
    expect(list.getAttribute('data-device-count')).toBe('3');
  });

  it('maps watchdogVersion from API rows into DeviceList', async () => {
    vi.mocked(fetchAllDevices).mockResolvedValueOnce({
      data: [
        { ...rawDevice(DEV_1, 'host-alpha'), watchdogVersion: '0.70.1' },
        { ...rawDevice(DEV_2, 'host-beta'), watchdogVersion: null },
      ],
    } as never);

    render(<DevicesPage />);

    const list = await screen.findByTestId('device-list');
    expect(list.getAttribute('data-watchdog-versions')).toBe('0.70.1,');
  });

  // #2503 — the opt-in WAN/LAN IP columns read these two fields straight off
  // the Device row, so this transform is the only thing between the API
  // payload and the rendered cell. A dropped or renamed field here blanks the
  // columns fleet-wide with nothing else going red.
  it('maps wanIp/lanIp from API rows into DeviceList, degrading non-strings to null', async () => {
    vi.mocked(fetchAllDevices).mockResolvedValueOnce({
      data: [
        { ...rawDevice(DEV_1, 'host-alpha'), wanIp: '198.51.100.24', lanIp: '192.168.1.10' },
        // Never authenticated / no inventory yet: both absent from the payload.
        rawDevice(DEV_2, 'host-beta'),
        // A malformed value must degrade to null (render a dash) rather than
        // reaching the cell and being displayed as "[object Object]".
        { ...rawDevice(DEV_3, 'host-gamma'), wanIp: { nope: true }, lanIp: 42 },
      ],
    } as never);

    render(<DevicesPage />);

    const list = await screen.findByTestId('device-list');
    expect(list.getAttribute('data-wan-ips')).toBe('198.51.100.24,,');
    expect(list.getAttribute('data-lan-ips')).toBe('192.168.1.10,,');
  });

  it('grid view shows all devices when no advanced filter is active', async () => {
    const { decodeFilterFromHash } = await import('./filterUrl');
    vi.mocked(decodeFilterFromHash).mockReturnValueOnce(null);

    render(<DevicesPage />);

    const gridButton = await screen.findByLabelText('Grid view');
    fireEvent.click(gridButton);

    expect(await screen.findByTestId(`device-card-${DEV_1}`)).toBeTruthy();
    expect(screen.getByTestId(`device-card-${DEV_2}`)).toBeTruthy();
    expect(screen.getByTestId(`device-card-${DEV_3}`)).toBeTruthy();
    expect(vi.mocked(fetchWithAuth).mock.calls.some(([url]) => String(url).startsWith('/filters/preview'))).toBe(false);
  });
});

// #4732: a failed /filters/preview (403 on a pinned orgId the caller can't
// access, 500, network error) must never render as a silently unfiltered
// list. useAdvancedFilterIds fails CLOSED (empty id set, `error: true`);
// these tests prove DevicesPage actually surfaces that in BOTH views, since
// only DeviceList (list view) gets an inline pill from its own suite —
// DevicesPage owns the toast (which is the ONLY signal in grid view) and the
// grid view's own persistent banner.
describe('DevicesPage — advanced filter preview failure surfaces in both views (#4732)', () => {
  function failPreview(status: number) {
    vi.mocked(fetchWithAuth).mockImplementation(async (url: string) => {
      if (url.startsWith('/filters/preview')) {
        return { ok: false, status, json: async () => ({ error: 'failed' }) } as unknown as Response;
      }
      return jsonResponse({ data: [] });
    });
  }

  it('list view: resolves to an empty (not null) id set and toasts the failure on a 403', async () => {
    const { showToast } = await import('../shared/Toast');
    failPreview(403);

    render(<DevicesPage />);

    const list = await screen.findByTestId('device-list');
    // Empty Set -> `[...set].sort().join(',')` is '' — distinguishable from
    // the "no filter" case (also '') only by the toast below firing, which
    // is exactly why `error` exists as a separate signal from `ids`.
    await waitFor(() => {
      expect(list.getAttribute('data-filter-ids')).toBe('');
    });

    await waitFor(() => {
      expect(vi.mocked(showToast)).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'error',
          message: expect.stringContaining('Advanced filter failed to load'),
        }),
      );
    });
  });

  it('grid view: renders zero cards and a persistent error banner (not just the transient toast) on a 500', async () => {
    failPreview(500);

    render(<DevicesPage />);

    const gridButton = await screen.findByLabelText('Grid view');
    fireEvent.click(gridButton);

    await waitFor(() => {
      expect(screen.getByTestId('device-filter-error-grid')).toBeTruthy();
    });
    expect(screen.queryByTestId(`device-card-${DEV_1}`)).toBeNull();
    expect(screen.queryByTestId(`device-card-${DEV_2}`)).toBeNull();
    expect(screen.queryByTestId(`device-card-${DEV_3}`)).toBeNull();
  });

  it('does not spam the toast on an unrelated re-render while the same failing filter stays active', async () => {
    const { showToast } = await import('../shared/Toast');
    failPreview(500);

    render(<DevicesPage />);
    await screen.findByTestId('device-list');

    const failureToasts = () =>
      vi.mocked(showToast).mock.calls.filter(([toast]) =>
        typeof toast.message === 'string' && toast.message.includes('Advanced filter failed to load'),
      ).length;

    await waitFor(() => expect(failureToasts()).toBe(1));

    // Toggle view mode twice (grid, then back to list) — a state change and
    // re-render on the page that does NOT touch `advancedFilter`. The error
    // toast fires once on the false->true transition only; it must not fire
    // again just because the page re-rendered for an unrelated reason.
    fireEvent.click(await screen.findByLabelText('Grid view'));
    fireEvent.click(await screen.findByLabelText('List view'));
    await screen.findByTestId('device-list');

    expect(failureToasts()).toBe(1);
  });
});

// The network arm is behind ENABLE_NETWORK_DEVICES_IN_LIST and OFF by default.
// The network arm is behind ENABLE_NETWORK_DEVICES_IN_LIST (on by default; this
// block covers the opt-out).
describe('DevicesPage — network arm disabled by default (#1322 flag)', () => {
  it('does not fetch network devices when the flag is off', async () => {
    flagState.ENABLE_NETWORK_DEVICES_IN_LIST = false;

    render(<DevicesPage />);

    // Wait for the initial load to settle (agent list renders).
    await screen.findByTestId('device-list');
    await waitFor(() => {
      expect(vi.mocked(fetchAllDevices)).toHaveBeenCalled();
    });

    // The network endpoint must never be hit when the feature is disabled.
    expect(vi.mocked(fetchAllNetworkDevices)).not.toHaveBeenCalled();
  });
});

// #1322 review fix (silent failure): the network-arm fetch must NOT mask a
// real auth failure. A 401 has to surface to the normal error/auth-redirect
// path (fetchWithAuth already logs the user out); only a non-auth failure
// (transient, or a legitimately-absent endpoint) degrades to an empty set so
// the agent fleet still renders.
describe('DevicesPage — network-arm fetch failure handling (#1322)', () => {
  it('surfaces a 401 from the network fetch instead of swallowing it to empty', async () => {
    // The web fetcher throws the raw Response on a non-OK status (after
    // fetchWithAuth has already attempted refresh + logout). A 401 must escape
    // the best-effort `.catch()` so the page renders the session-expired UI.
    // Use a real Response so the `err instanceof Response` guard in DevicesPage
    // matches exactly as it would at runtime.
    const unauthorized = new Response(null, { status: 401 });
    vi.mocked(fetchAllNetworkDevices).mockRejectedValueOnce(unauthorized);

    render(<DevicesPage />);

    // The error banner maps a 401 Response to "Session expired" (errorMessages).
    expect(await screen.findByText('Session expired')).toBeTruthy();
    // And the agent list/grid must NOT be rendered as if load succeeded.
    expect(screen.queryByTestId(`device-card-${DEV_1}`)).toBeNull();
  });

  it('still degrades a non-401 network-fetch failure to an empty network set', async () => {
    // A transient/non-auth failure keeps the graceful degrade: the agent
    // fleet renders, no error banner.
    vi.mocked(fetchAllNetworkDevices).mockRejectedValueOnce(new Error('boom'));
    const { decodeFilterFromHash } = await import('./filterUrl');
    vi.mocked(decodeFilterFromHash).mockReturnValueOnce(null);

    render(<DevicesPage />);

    // Agent devices still load; no session-expired / error banner.
    expect(await screen.findByTestId('device-list')).toBeTruthy();
    expect(screen.queryByText('Session expired')).toBeNull();
    expect(screen.queryByText('Failed to load')).toBeNull();
  });
});

// #1629 follow-up: a 403 on the devices load is a permission denial, not an
// expired session. The web fetcher throws the raw Response on a non-OK status,
// so DevicesPage catches a 403 Response and must render the access-denied state
// (no misleading "session expired / try again"), not the generic error banner.
describe('DevicesPage — 403 renders access-denied (not session expired)', () => {
  it('renders AccessDenied when the devices fetch returns 403', async () => {
    const { decodeFilterFromHash } = await import('./filterUrl');
    vi.mocked(decodeFilterFromHash).mockReturnValueOnce(null);
    // fetchAllDevices throws the raw Response on a non-OK status (its contract).
    vi.mocked(fetchAllDevices).mockRejectedValueOnce(new Response(null, { status: 403 }));

    render(<DevicesPage />);

    expect(await screen.findByTestId('access-denied')).toBeTruthy();
    expect(screen.getByText('Access denied')).toBeTruthy();
    expect(screen.getByText("You don't have permission to view devices.")).toBeTruthy();
    // Must NOT show the session-expired copy or a retry on a permission denial.
    expect(screen.queryByText('Session expired')).toBeNull();
    expect(screen.queryByText('Try again')).toBeNull();
    expect(screen.queryByTestId(`device-card-${DEV_1}`)).toBeNull();
  });
});

// Regression: multi-select "Run Script" sent an EMPTY deviceIds array → the API
// rejected it with 400 "Array must contain at least one item". Root cause: the
// ScriptPickerModal called onSelect() then onClose(), and onClose
// (closeScriptPicker) reset scriptTargetDevices to [] BEFORE the confirm
// dialog's doExecuteScript read it. The selected devices must be captured into
// pendingScriptRun so execution is independent of the wiped state.
describe('DevicesPage — multi-select run script keeps its target devices', () => {
  async function renderAgentFleet() {
    const { decodeFilterFromHash } = await import('./filterUrl');
    vi.mocked(decodeFilterFromHash).mockReturnValue(null); // no advanced filter
    render(<DevicesPage />);
    const list = await screen.findByTestId('device-list');
    await waitFor(() => expect(list.getAttribute('data-device-count')).toBe('3'));
    return list;
  }

  it('executes with the originally-selected device ids, not an empty array', async () => {
    const { executeScript } = await import('../../services/deviceActions');
    vi.mocked(executeScript).mockResolvedValue({
      requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      status: 'queued',
      targets: [DEV_1, DEV_2, DEV_3].map((requestedDeviceId, index) => ({
        requestedDeviceId,
        admission: 'admitted' as const,
        executionId: `execution-${index + 1}`,
      })),
    } as never);

    await renderAgentFleet();

    // Bulk "run script" over the full fleet → opens the (stubbed) picker.
    fireEvent.click(screen.getByTestId('bulk-run-script'));
    // Selecting a script fires onSelect + onClose, then the confirm dialog shows.
    fireEvent.click(await screen.findByTestId('pick-script'));

    // The scope-confirm message is computed from pendingScriptRun.devices too —
    // a regression back to the wiped scriptTargetDevices would render
    // "0 devices". Assert the real count is shown before confirming.
    expect(await screen.findByText(/on 3 devices/i)).toBeTruthy();

    // Confirm the scope-gated run.
    fireEvent.click(await screen.findByTestId('confirm-fleet-action'));

    await waitFor(() => {
      expect(vi.mocked(executeScript)).toHaveBeenCalledTimes(1);
    });
    const [scriptId, deviceIds] = vi.mocked(executeScript).mock.calls[0];
    expect(scriptId).toBe('script-1');
    expect([...(deviceIds as string[])].sort()).toEqual([DEV_1, DEV_2, DEV_3].sort());
  });

  // #11553: a single-device run toasted "Script Queued One" (a humanized key)
  // and never said the device was offline. The offline variant must say the
  // script runs on reconnect, with real copy and the script/host interpolated.
  it.each([
    ['queued_offline', /queued for .* — runs when the device reconnects/i],
    ['queued_live', /queued for [^—]*$/i],
  ])('single-device run with delivery %s toasts real copy', async (delivery, expected) => {
    const { executeScript } = await import('../../services/deviceActions');
    const { showToast } = await import('../shared/Toast');
    vi.mocked(executeScript).mockResolvedValue({
      requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      status: 'queued',
      targets: [{ requestedDeviceId: DEV_1, admission: 'admitted' as const, executionId: 'execution-1', delivery }],
    } as never);

    await renderAgentFleet();
    fireEvent.click(await screen.findByLabelText('Grid view'));
    fireEvent.click(await screen.findByTestId(`card-run-script-${DEV_1}`));
    fireEvent.click(await screen.findByTestId('pick-script'));
    const confirm = screen.queryByTestId('confirm-fleet-action');
    if (confirm) fireEvent.click(confirm);

    await waitFor(() => expect(vi.mocked(executeScript)).toHaveBeenCalledTimes(1));
    await waitFor(() => {
      const successes = vi.mocked(showToast).mock.calls
        .map(([toast]) => toast)
        .filter((toast) => toast.type === 'success')
        .map((toast) => toast.message ?? '');
      expect(successes.some((m) => expected.test(m))).toBe(true);
      expect(successes.some((m) => /Script Queued One/.test(m))).toBe(false);
    });
  });

  it('does not show a queued-success toast when a valid 201 rejects every target', async () => {
    const { executeScript } = await import('../../services/deviceActions');
    const { showToast } = await import('../shared/Toast');
    vi.mocked(executeScript).mockResolvedValue({
      requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      status: 'rejected',
      targets: [
        { requestedDeviceId: DEV_1, admission: 'suppressed', reasonCode: 'maintenance_suppressed' },
        { requestedDeviceId: DEV_2, admission: 'denied', reasonCode: 'site_access_denied' },
        { requestedDeviceId: DEV_3, admission: 'excluded', reasonCode: 'device_decommissioned' },
      ],
    } as never);

    await renderAgentFleet();
    fireEvent.click(screen.getByTestId('bulk-run-script'));
    fireEvent.click(await screen.findByTestId('pick-script'));
    fireEvent.click(await screen.findByTestId('confirm-fleet-action'));

    await waitFor(() => expect(vi.mocked(executeScript)).toHaveBeenCalledTimes(1));
    const toastTypes = vi.mocked(showToast).mock.calls.map(([toast]) => toast.type);
    expect(toastTypes).toContain('error');
    expect(toastTypes).not.toContain('success');
  });

  // #12887 review: the partial-success toast was a hardcoded English string.
  it('toasts the translated partial-admission copy when some targets are refused', async () => {
    const { executeScript } = await import('../../services/deviceActions');
    const { showToast } = await import('../shared/Toast');
    vi.mocked(executeScript).mockResolvedValue({
      requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      status: 'queued',
      targets: [
        { requestedDeviceId: DEV_1, admission: 'admitted', executionId: 'execution-1' },
        { requestedDeviceId: DEV_2, admission: 'admitted', executionId: 'execution-2' },
        { requestedDeviceId: DEV_3, admission: 'denied', reasonCode: 'site_access_denied' },
      ],
    } as never);

    await renderAgentFleet();
    fireEvent.click(screen.getByTestId('bulk-run-script'));
    fireEvent.click(await screen.findByTestId('pick-script'));
    fireEvent.click(await screen.findByTestId('confirm-fleet-action'));

    await waitFor(() => expect(vi.mocked(showToast)).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'warning', message: expect.stringMatching(/^2 of 3 devices queued; 1 not admitted \(.+\)\.$/) }),
    ));
    const warning = vi.mocked(showToast).mock.calls.find(([toast]) => toast.type === 'warning')![0];
    expect(warning.message).not.toContain('site_access_denied');
  });
});

// #1322 specialist-panel HIGH: network rows (deviceClass='network', whose id is
// a discovered_assets.id NOT a devices.id) flowed into agent-only bulk actions.
// toggleMaintenanceMode → PATCH /devices/:id/maintenance 404s on an asset id and
// THROWS; with no per-item catch the loop aborted and silently skipped every
// real agent device after the network row. Fix: (a) drop network rows from
// agent-only bulk actions with a clear message, and (b) per-item try/catch so
// one failure can't abort the batch.
describe('DevicesPage — bulk actions exclude network rows + survive per-item failure (#1322)', () => {
  beforeEach(openOnAllClasses);
  const NET_1 = '44444444-4444-4444-4444-444444444444';

  function rawNetworkDevice(id: string, hostname: string) {
    return {
      id,
      deviceClass: 'network',
      assetType: 'printer',
      hostname,
      status: 'online',
      lastSeenAt: new Date().toISOString(),
      orgId: 'org-1',
      siteId: 'site-1',
      tags: [],
      // The discovered asset's own address (routes/devices/network.ts emits
      // `ipAddress`); the network arm renames it to lanIp — see the #2503 test.
      ipAddress: '192.168.1.55',
    };
  }

  // #2503 — the network arm is the ONLY place the `ipAddress` -> `lanIp`
  // rename happens, and the transform guards it with `typeof === 'string'`, so
  // a rename on the API side would silently blank the LAN IP column for every
  // discovered asset with nothing logged. Pin both halves: the rename, and the
  // fact that a discovered asset never claims a WAN address.
  it('maps a discovered asset ipAddress to lanIp and leaves wanIp null', async () => {
    const { decodeFilterFromHash } = await import('./filterUrl');
    vi.mocked(decodeFilterFromHash).mockReturnValue(null);
    vi.mocked(fetchAllDevices).mockResolvedValueOnce({ data: [] } as never);
    vi.mocked(fetchAllNetworkDevices).mockResolvedValue({
      data: [rawNetworkDevice(NET_1, 'Lobby Printer')],
      total: 1,
      pagesWalked: 1,
    } as never);

    render(<DevicesPage />);

    const list = await screen.findByTestId('device-list');
    await waitFor(() => {
      expect(list.getAttribute('data-device-count')).toBe('1');
    });
    expect(list.getAttribute('data-lan-ips')).toBe('192.168.1.55');
    expect(list.getAttribute('data-wan-ips')).toBe('');
  });

  // RMM-QA-176 D10: bulk `maintenance-on` no longer fires N requests from the
  // click. It opens MaintenanceModeDialog, which collects the now-REQUIRED
  // reason + duration and makes ONE call to POST /devices/bulk/maintenance
  // under ONE step-up grant. These helpers drive that dialog so the cases below
  // keep asserting the same intent against the new shape.
  async function submitMaintenanceDialog(reason = 'scheduled patching') {
    const textarea = await screen.findByTestId('maintenance-reason');
    fireEvent.change(textarea, { target: { value: reason } });
    fireEvent.click(screen.getByTestId('maintenance-submit'));
  }

  async function renderWithFleet() {
    const { decodeFilterFromHash } = await import('./filterUrl');
    vi.mocked(decodeFilterFromHash).mockReturnValue(null); // no advanced filter
    vi.mocked(fetchAllNetworkDevices).mockResolvedValue({
      data: [rawNetworkDevice(NET_1, 'Lobby Printer')],
      total: 1,
      pagesWalked: 1,
    } as never);

    render(<DevicesPage />);
    // The unfiltered fleet = 3 agent + 1 network = 4 rows handed to DeviceList.
    const list = await screen.findByTestId('device-list');
    await waitFor(() => {
      expect(list.getAttribute('data-device-count')).toBe('4');
    });
    return list;
  }

  // FLIPPED (RMM-QA-176). Was: 'skips the network row and only toggles
  // maintenance on the 3 agent devices' — it asserted
  // toggleMaintenanceMode toHaveBeenCalledTimes(3) and the targeted-id list of
  // the client loop. Same intent, now against the single server-side call.
  it('sends ONE bulk maintenance call carrying the 3 agent ids, never the network asset id', async () => {
    const { bulkEnterMaintenanceMode, enterMaintenanceMode } = await import('../../services/deviceActions');
    const { showToast } = await import('../shared/Toast');
    vi.mocked(bulkEnterMaintenanceMode).mockResolvedValue({
      succeeded: [DEV_1, DEV_2, DEV_3].map(deviceId => ({ deviceId, action: 'enable', maintenanceUntil: 'x' })),
      failed: [],
    } as never);

    await renderWithFleet();
    fireEvent.click(screen.getByTestId('bulk-maintenance-on'));
    await submitMaintenanceDialog();

    await waitFor(() => {
      expect(vi.mocked(bulkEnterMaintenanceMode)).toHaveBeenCalledTimes(1);
    });
    // One call for the whole set — N single-device calls would demand N
    // step-up grants and 403 on every one of them.
    expect(vi.mocked(enterMaintenanceMode)).not.toHaveBeenCalled();
    const body = vi.mocked(bulkEnterMaintenanceMode).mock.calls[0][0];
    // The network asset id must NEVER reach the maintenance endpoint.
    expect(body.deviceIds).not.toContain(NET_1);
    expect([...body.deviceIds].sort()).toEqual([DEV_1, DEV_2, DEV_3].sort());
    expect(body.reason).toBe('scheduled patching');

    // User is told the network device was skipped, then the success summary.
    const messages = vi.mocked(showToast).mock.calls.map(c => c[0].message ?? '');
    expect(messages.some(m => /network device.*skipped/i.test(m))).toBe(true);
    expect(messages.some(m => /3 devices put into maintenance mode/i.test(m))).toBe(true);
  });

  // FLIPPED (RMM-QA-176). Was: 'does not abort the batch when one agent device
  // fails mid-loop (per-item catch)'. The per-item catch is gone with the loop;
  // the server now reports per-device outcomes in `failed[]`, and the SAME
  // intent — one device's failure neither aborts the batch nor is swallowed —
  // is asserted against that list.
  it('renders the partial-failure summary from the response failed[] (a 200 is not a success)', async () => {
    const { bulkEnterMaintenanceMode } = await import('../../services/deviceActions');
    const { showToast } = await import('../shared/Toast');
    vi.mocked(bulkEnterMaintenanceMode).mockResolvedValue({
      succeeded: [DEV_2, DEV_3].map(deviceId => ({ deviceId, action: 'enable', maintenanceUntil: 'x' })),
      failed: [{ deviceId: DEV_1, code: 'STATE_CONFLICT', message: 'nope' }],
    } as never);

    await renderWithFleet();
    fireEvent.click(screen.getByTestId('bulk-maintenance-on'));
    await submitMaintenanceDialog();

    await waitFor(() => expect(vi.mocked(bulkEnterMaintenanceMode)).toHaveBeenCalledTimes(1));

    const toasts = vi.mocked(showToast).mock.calls.map(c => c[0]);
    const summary = toasts.find(x => /2 device.*maintenance mode.*1 failed/i.test(x.message ?? ''));
    expect(summary).toBeDefined();
    expect(summary!.type).toBe('error');
  });

  // The negative case that "always report success" would pass without: the
  // bulk route answers 200 with an EMPTY `succeeded` when every device fails
  // preflight. Reporting that as success would tell the technician the fleet
  // is suppressed when nothing is.
  it('reports an ALL-FAILED 200 as a failure, never as success', async () => {
    const { bulkEnterMaintenanceMode } = await import('../../services/deviceActions');
    const { showToast } = await import('../shared/Toast');
    vi.mocked(bulkEnterMaintenanceMode).mockResolvedValue({
      succeeded: [],
      failed: [DEV_1, DEV_2, DEV_3].map(deviceId => ({
        deviceId,
        code: 'DECOMMISSIONED',
        message: 'Cannot change maintenance mode for a decommissioned device.',
      })),
    } as never);

    await renderWithFleet();
    fireEvent.click(screen.getByTestId('bulk-maintenance-on'));
    await submitMaintenanceDialog();

    await waitFor(() => expect(vi.mocked(bulkEnterMaintenanceMode)).toHaveBeenCalledTimes(1));

    const afterSubmit = vi.mocked(showToast).mock.calls.map(c => c[0]);
    const allFailed = afterSubmit.find(x => /failed to update maintenance mode for all 3/i.test(x.message ?? ''));
    expect(allFailed).toBeDefined();
    expect(allFailed!.type).toBe('error');
    // And nothing anywhere claimed devices went INTO maintenance.
    expect(
      afterSubmit.some(x => x.type === 'success' && /maintenance mode/i.test(x.message ?? '')),
    ).toBe(false);
  });

  it('blocks a network-only selection from an agent-only action with a clear message', async () => {
    // Unchanged in meaning: the agent-only maintenance endpoint must not be
    // reached at all. Only the service name moved.
    const { bulkEnterMaintenanceMode } = await import('../../services/deviceActions');
    const { showToast } = await import('../shared/Toast');

    const { decodeFilterFromHash } = await import('./filterUrl');
    vi.mocked(decodeFilterFromHash).mockReturnValue(null);
    // Only a network device in the fleet → selection is network-only.
    vi.mocked(fetchAllDevices).mockResolvedValue({ data: [] } as never);
    vi.mocked(fetchAllNetworkDevices).mockResolvedValue({
      data: [rawNetworkDevice(NET_1, 'Lobby Printer')],
      total: 1,
      pagesWalked: 1,
    } as never);

    render(<DevicesPage />);
    const list = await screen.findByTestId('device-list');
    await waitFor(() => expect(list.getAttribute('data-device-count')).toBe('1'));

    fireEvent.click(screen.getByTestId('bulk-decommission'));

    // No agent endpoint was hit, and the user got a clear "agent only" message.
    await waitFor(() => {
      const messages = vi.mocked(showToast).mock.calls.map(c => c[0].message ?? '');
      expect(messages.some(m => /applies to agent devices only/i.test(m))).toBe(true);
    });
    expect(vi.mocked(bulkEnterMaintenanceMode)).not.toHaveBeenCalled();
  });
});

// #1424 slice 2 (follow-up): the [ All | Agent | Network ] class segment
// narrows the merged list by deviceClass. Pure client-side filter over the
// already-merged set; only shown when the network arm is enabled.
describe('DevicesPage — device class segment filter (#1424)', () => {
  const NET_3 = '66666666-6666-6666-6666-666666666666';

  function rawNetworkDevice(id: string, hostname: string) {
    return {
      id,
      deviceClass: 'network',
      assetType: 'printer',
      hostname,
      status: 'online',
      lastSeenAt: new Date().toISOString(),
      orgId: 'org-1',
      siteId: 'site-1',
      tags: [],
    };
  }

  beforeEach(() => {
    // Reset the hash so a prior test's segment choice doesn't seed this mount;
    // these cases start from the merged All view.
    openOnAllClasses();
  });

  async function renderMixedFleet() {
    const { decodeFilterFromHash } = await import('./filterUrl');
    vi.mocked(decodeFilterFromHash).mockReturnValue(null); // no advanced filter
    vi.mocked(fetchAllNetworkDevices).mockResolvedValue({
      data: [rawNetworkDevice(NET_3, 'Lobby Printer')],
      total: 1,
      pagesWalked: 1,
    } as never);
    render(<DevicesPage />);
    const list = await screen.findByTestId('device-list');
    // 3 agent + 1 network = 4 rows in the merged "All" view.
    await waitFor(() => expect(list.getAttribute('data-device-count')).toBe('4'));
    return list;
  }

  it('shows per-segment counts (All / Agent / Network)', async () => {
    await renderMixedFleet();
    expect(screen.getByTestId('device-class-segment-all')).toHaveTextContent('4');
    expect(screen.getByTestId('device-class-segment-agent')).toHaveTextContent('3');
    expect(screen.getByTestId('device-class-segment-network')).toHaveTextContent('1');
  });

  it('narrows the list to network rows when the Network segment is chosen', async () => {
    const list = await renderMixedFleet();
    fireEvent.click(screen.getByTestId('device-class-segment-network'));
    await waitFor(() => expect(list.getAttribute('data-device-count')).toBe('1'));
  });

  it('narrows the list to agent rows when the Agent segment is chosen', async () => {
    const list = await renderMixedFleet();
    fireEvent.click(screen.getByTestId('device-class-segment-agent'));
    await waitFor(() => expect(list.getAttribute('data-device-count')).toBe('3'));
  });

  // #5874: the page opens on Agent (managed endpoints), not the merged view.
  async function renderMixedFleetRaw() {
    const { decodeFilterFromHash } = await import('./filterUrl');
    vi.mocked(decodeFilterFromHash).mockReturnValue(null);
    vi.mocked(fetchAllNetworkDevices).mockResolvedValue({
      data: [rawNetworkDevice(NET_3, 'Lobby Printer')],
      total: 1,
      pagesWalked: 1,
    } as never);
    render(<DevicesPage />);
    const list = await screen.findByTestId('device-list');
    // Wait for the merged fetch to land (All counts every arm).
    await waitFor(() => expect(screen.getByTestId('device-class-segment-all')).toHaveTextContent('4'));
    return list;
  }

  it('opens on the Agent segment when there is no hash and no remembered choice (#5874)', async () => {
    history.replaceState(null, '', '/devices');
    const list = await renderMixedFleetRaw();
    await waitFor(() => expect(list.getAttribute('data-device-count')).toBe('3'));
    expect(screen.getByTestId('device-class-segment-agent')).toHaveAttribute('aria-pressed', 'true');
  });

  it('reopens on the last segment the user chose (#5874)', async () => {
    history.replaceState(null, '', '/devices');
    const first = await renderMixedFleetRaw();
    fireEvent.click(screen.getByTestId('device-class-segment-all'));
    await waitFor(() => expect(first.getAttribute('data-device-count')).toBe('4'));
    cleanup();
    history.replaceState(null, '', '/devices');
    const list = await renderMixedFleetRaw();
    await waitFor(() => expect(list.getAttribute('data-device-count')).toBe('4'));
  });

  it('a deviceClass deep link wins over the remembered choice and does not overwrite it (#5874)', async () => {
    history.replaceState(null, '', '/devices#deviceClass=network');
    const list = await renderMixedFleetRaw();
    await waitFor(() => expect(list.getAttribute('data-device-count')).toBe('1'));
    cleanup();
    history.replaceState(null, '', '/devices');
    const next = await renderMixedFleetRaw();
    await waitFor(() => expect(next.getAttribute('data-device-count')).toBe('3'));
  });

  it('keeps the chosen segment when a modal overwrites and then clears the hash (#5874 review)', async () => {
    // Deep-linked Network, nothing remembered — the fallback (Agent) differs
    // from what the user is looking at.
    history.replaceState(null, '', '/devices#deviceClass=network');
    const list = await renderMixedFleetRaw();
    await waitFor(() => expect(list.getAttribute('data-device-count')).toBe('1'));

    // "Add network asset" puts its token first and keeps the list's keys (#13862);
    // an outside writer may still clear the whole hash, as below.
    fireEvent.click(screen.getByTestId('devices-page-add-menu-trigger'));
    fireEvent.click(screen.getByTestId('devices-page-add-menu-network-asset'));
    expect(window.location.hash).toBe('#add-network-asset&deviceClass=network');
    await act(async () => { await new Promise(r => setTimeout(r, 20)); });
    window.location.hash = '';
    await act(async () => { await new Promise(r => setTimeout(r, 20)); });

    expect(list.getAttribute('data-device-count')).toBe('1');
    expect(screen.getByTestId('device-class-segment-network')).toHaveAttribute('aria-pressed', 'true');
  });

  it('ignores a remembered Network choice when the segment is hidden (#5874)', async () => {
    flagState.ENABLE_NETWORK_DEVICES_IN_LIST = false;
    window.localStorage.setItem('breeze.devices.deviceClass', 'network');
    const { decodeFilterFromHash } = await import('./filterUrl');
    vi.mocked(decodeFilterFromHash).mockReturnValue(null);
    render(<DevicesPage />);
    const list = await screen.findByTestId('device-list');
    await waitFor(() => expect(list.getAttribute('data-device-count')).toBe('3'));
    expect(screen.queryByTestId('device-class-segment')).toBeNull();
  });

  it('hides the segment entirely when the network arm is disabled', async () => {
    flagState.ENABLE_NETWORK_DEVICES_IN_LIST = false;
    const { decodeFilterFromHash } = await import('./filterUrl');
    vi.mocked(decodeFilterFromHash).mockReturnValue(null);
    render(<DevicesPage />);
    await screen.findByTestId('device-list');
    expect(screen.queryByTestId('device-class-segment')).toBeNull();
  });
});

// #1424 slice 2: selecting a row routes by deviceClass — network-discovered
// assets open the new native Devices detail page (/devices/network/:id) instead
// of bouncing out to Discovery; agent rows keep the /devices/:id route.
describe('DevicesPage — row selection routes by device class (#1424)', () => {
  beforeEach(openOnAllClasses);
  const NET_2 = '55555555-5555-5555-5555-555555555555';

  function rawNetworkDevice(id: string, hostname: string) {
    return {
      id,
      deviceClass: 'network',
      assetType: 'printer',
      hostname,
      status: 'online',
      lastSeenAt: new Date().toISOString(),
      orgId: 'org-1',
      siteId: 'site-1',
      tags: [],
    };
  }

  it('routes a network row to the native /devices/network/:id detail page', async () => {
    const { decodeFilterFromHash } = await import('./filterUrl');
    vi.mocked(decodeFilterFromHash).mockReturnValue(null);
    vi.mocked(fetchAllNetworkDevices).mockResolvedValue({
      data: [rawNetworkDevice(NET_2, 'Lobby Printer')],
      total: 1,
      pagesWalked: 1,
    } as never);

    render(<DevicesPage />);
    const selectBtn = await screen.findByTestId(`select-${NET_2}`);
    fireEvent.click(selectBtn);

    expect(vi.mocked(navigateTo)).toHaveBeenCalledWith(`/devices/network/${NET_2}`);
  });

  it('routes an agent row to the /devices/:id detail page', async () => {
    const { decodeFilterFromHash } = await import('./filterUrl');
    vi.mocked(decodeFilterFromHash).mockReturnValue(null);

    render(<DevicesPage />);
    const selectBtn = await screen.findByTestId(`select-${DEV_1}`);
    fireEvent.click(selectBtn);

    expect(vi.mocked(navigateTo)).toHaveBeenCalledWith(`/devices/${DEV_1}`);
  });
});

// #2251 — decommissioned devices are hidden by default with no cue that they
// exist. The page must surface a "N removed hidden — show" hint in both
// views. #5023 paper cut: "show" ADDS the removed rows to whatever is on
// screen (page-level showRemoved flag) instead of swapping the view to a
// removed-only status filter; the hint then flips to "N removed shown — hide".
describe('DevicesPage — hidden-decommissioned hint (#2251, #5023)', () => {
  it('grid view: "show" adds the removed cards alongside the active one, leaves the filter alone, and offers "hide"', async () => {
    const { decodeFilterFromHash, writeFilterToHash } = await import('./filterUrl');
    vi.mocked(decodeFilterFromHash).mockReturnValueOnce(null);
    vi.mocked(fetchAllDevices).mockResolvedValue({
      data: [
        rawDevice(DEV_1, 'host-alpha'),
        { ...rawDevice(DEV_2, 'host-beta'), status: 'decommissioned' },
        { ...rawDevice(DEV_3, 'host-gamma'), status: 'decommissioned' },
      ],
    } as never);

    render(<DevicesPage />);
    fireEvent.click(await screen.findByLabelText('Grid view'));

    // Hidden rows are called out; only the online card renders.
    const hint = await screen.findByTestId('decommissioned-hidden-hint');
    expect(hint).toHaveTextContent('2 removed hidden');
    expect(screen.getByTestId(`device-card-${DEV_1}`)).toBeTruthy();
    expect(screen.queryByTestId(`device-card-${DEV_2}`)).toBeNull();

    fireEvent.click(screen.getByTestId('decommissioned-hidden-show'));

    // The removed cards are ADDED — the active card stays, the hidden hint
    // gives way to the "shown — hide" line.
    expect(await screen.findByTestId(`device-card-${DEV_2}`)).toBeTruthy();
    expect(screen.getByTestId(`device-card-${DEV_3}`)).toBeTruthy();
    expect(screen.getByTestId(`device-card-${DEV_1}`)).toBeTruthy();
    expect(screen.queryByTestId('decommissioned-hidden-hint')).toBeNull();
    const shown = screen.getByTestId('decommissioned-shown-hint');
    expect(shown).toHaveTextContent('2 removed shown');

    // No filter was applied or rewritten — the advanced filter is untouched.
    expect(vi.mocked(writeFilterToHash).mock.calls.some(([f]) => f !== null)).toBe(false);
    expect(
      vi.mocked(fetchWithAuth).mock.calls.some(([url]) => String(url).startsWith('/filters/preview'))
    ).toBe(false);

    // "hide" restores the default view.
    fireEvent.click(screen.getByTestId('decommissioned-hidden-hide'));
    await waitFor(() => {
      expect(screen.queryByTestId(`device-card-${DEV_2}`)).toBeNull();
    });
    expect(screen.getByTestId(`device-card-${DEV_1}`)).toBeTruthy();
    expect(screen.getByTestId('decommissioned-hidden-hint')).toHaveTextContent('2 removed hidden');
  });

  it('grid view: the hint counts only removed devices the advanced filter admits', async () => {
    const { decodeFilterFromHash } = await import('./filterUrl');
    vi.mocked(decodeFilterFromHash).mockReturnValueOnce({
      operator: 'AND',
      conditions: [{ field: 'os', operator: 'equals', value: 'windows' }],
    });
    vi.mocked(fetchAllDevices).mockResolvedValue({
      data: [
        rawDevice(DEV_1, 'host-alpha'),
        { ...rawDevice(DEV_2, 'host-beta'), status: 'decommissioned' },
        { ...rawDevice(DEV_3, 'host-gamma'), status: 'decommissioned' },
      ],
    } as never);
    // The os filter admits the active device and ONE of the two removed ones.
    vi.mocked(fetchWithAuth).mockImplementation(async (url: string) => {
      if (url.startsWith('/filters/preview')) {
        return jsonResponse({
          data: { totalCount: 2, deviceIds: [DEV_1, DEV_2], evaluatedAt: new Date().toISOString() },
        });
      }
      return jsonResponse({ data: [] });
    });

    render(<DevicesPage />);
    fireEvent.click(await screen.findByLabelText('Grid view'));

    const hint = await screen.findByTestId('decommissioned-hidden-hint');
    await waitFor(() => expect(hint).toHaveTextContent('1 removed hidden'));

    fireEvent.click(screen.getByTestId('decommissioned-hidden-show'));
    expect(await screen.findByTestId(`device-card-${DEV_2}`)).toBeTruthy();
    // DEV_3 is excluded by the filter, not by the hidden-by-default rule.
    expect(screen.queryByTestId(`device-card-${DEV_3}`)).toBeNull();
    expect(screen.getByTestId('decommissioned-shown-hint')).toHaveTextContent('1 removed shown');
  });

  it('grid view renders no hint when no decommissioned devices exist', async () => {
    const { decodeFilterFromHash } = await import('./filterUrl');
    vi.mocked(decodeFilterFromHash).mockReturnValueOnce(null);

    render(<DevicesPage />);
    fireEvent.click(await screen.findByLabelText('Grid view'));

    await screen.findByTestId(`device-card-${DEV_1}`);
    expect(screen.queryByTestId('decommissioned-hidden-hint')).toBeNull();
  });

  it('list view: "show" flips includeDecommissioned without rewriting the existing filter; "hide" flips it back', async () => {
    const { decodeFilterFromHash, writeFilterToHash } = await import('./filterUrl');
    const existing = {
      operator: 'AND' as const,
      conditions: [
        { field: 'os', operator: 'equals' as const, value: 'windows' },
        { field: 'status', operator: 'equals' as const, value: 'online' },
      ],
    };
    vi.mocked(decodeFilterFromHash).mockReturnValueOnce(existing);

    render(<DevicesPage />);
    const list = await screen.findByTestId('device-list');
    expect(list.getAttribute('data-include-decommissioned')).toBe('false');
    expect(list.getAttribute('data-can-hide-decommissioned')).toBe('false');

    fireEvent.click(screen.getByTestId('stub-show-decommissioned'));

    await waitFor(() => {
      expect(list.getAttribute('data-include-decommissioned')).toBe('true');
    });
    expect(list.getAttribute('data-can-hide-decommissioned')).toBe('true');
    // status=online is NOT replaced — the tech's filter survives "show".
    const lastWritten = vi.mocked(writeFilterToHash).mock.calls.at(-1)?.[0];
    expect(lastWritten).toEqual(existing);

    fireEvent.click(screen.getByTestId('stub-hide-decommissioned'));
    await waitFor(() => {
      expect(list.getAttribute('data-include-decommissioned')).toBe('false');
    });
    expect(list.getAttribute('data-can-hide-decommissioned')).toBe('false');
  });

  it('list view: an explicit Decommissioned status filter shows the rows with no "hide" affordance', async () => {
    const { decodeFilterFromHash } = await import('./filterUrl');
    vi.mocked(decodeFilterFromHash).mockReturnValueOnce({
      operator: 'AND',
      conditions: [{ field: 'status', operator: 'equals', value: 'decommissioned' }],
    });

    render(<DevicesPage />);
    const list = await screen.findByTestId('device-list');
    await waitFor(() => {
      expect(list.getAttribute('data-include-decommissioned')).toBe('true');
    });
    // The filter (not the showRemoved flag) is what unhid them, so "hide"
    // would be a no-op — it must not be offered.
    expect(list.getAttribute('data-can-hide-decommissioned')).toBe('false');
  });
});

// -----------------------------------------------------------------------------
// vm_host bulk link chain (#2308) — the 'link-vm-host' action string is the
// contract between DeviceList's bulk menu and DevicesPage.handleBulkAction. If
// either side drifts, the menu item goes silently dead: this drives the full
// chain (action → REAL LinkVmHostModal → confirm → service call → refetch).
// -----------------------------------------------------------------------------
describe('DevicesPage — vm_host bulk link chain (#2308)', () => {
  it("handles 'link-vm-host': opens the host picker, confirms, calls the service with host + ids, refetches", async () => {
    const { linkDevicesVmHost } = await import('../../services/deviceActions');
    vi.mocked(linkDevicesVmHost).mockResolvedValue({ id: 'grp-vm' } as never);

    render(<DevicesPage />);
    await screen.findByTestId('device-list');

    fireEvent.click(screen.getByTestId('bulk-link-vm-host'));

    // The real modal (not a stub) renders over the selection.
    await screen.findByTestId('vm-host-modal');

    // Confirm is disabled until a host is picked.
    expect(screen.getByTestId('vm-host-confirm')).toBeDisabled();
    fireEvent.click(screen.getByTestId(`vm-host-option-${DEV_1}`).querySelector('input')!);

    const fetchCountBefore = vi.mocked(fetchAllDevices).mock.calls.length;
    fireEvent.click(screen.getByTestId('vm-host-confirm'));

    await waitFor(() => {
      expect(linkDevicesVmHost).toHaveBeenCalledWith(DEV_1, [DEV_1, DEV_2, DEV_3]);
    });
    // Success closes the modal and refetches the fleet.
    await waitFor(() => {
      expect(screen.queryByTestId('vm-host-modal')).toBeNull();
    });
    expect(vi.mocked(fetchAllDevices).mock.calls.length).toBeGreaterThan(fetchCountBefore);
  });

  it('surfaces a service failure as an error toast and keeps the modal open for retry', async () => {
    const { linkDevicesVmHost } = await import('../../services/deviceActions');
    const { showToast } = await import('../shared/Toast');
    vi.mocked(linkDevicesVmHost).mockRejectedValue(new Error('All linked devices must belong to the same organization'));

    render(<DevicesPage />);
    await screen.findByTestId('device-list');

    fireEvent.click(screen.getByTestId('bulk-link-vm-host'));
    await screen.findByTestId('vm-host-modal');
    fireEvent.click(screen.getByTestId(`vm-host-option-${DEV_2}`).querySelector('input')!);
    fireEvent.click(screen.getByTestId('vm-host-confirm'));

    await waitFor(() => {
      expect(vi.mocked(showToast)).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'error', message: expect.stringContaining('same organization') }),
      );
    });
    // Modal stays open — the user can pick again or cancel.
    expect(screen.getByTestId('vm-host-modal')).toBeInTheDocument();
  });
});

// -----------------------------------------------------------------------------
// #13493: a selection holding devices of ONE existing link group plus unlinked
// devices extends that group (PATCH addDeviceIds) instead of a create that the
// API answers with 409 "already part of a link group".
// -----------------------------------------------------------------------------
describe('DevicesPage — add to an existing link group (#13493)', () => {
  function linkPatchCalls() {
    return vi.mocked(fetchWithAuth).mock.calls.filter(
      ([url, init]) => String(url).startsWith('/devices/link-groups/') && init?.method === 'PATCH',
    );
  }

  it('link-vm-host with an existing host + unlinked VMs PATCHes addDeviceIds and opens no host picker', async () => {
    const { linkDevicesVmHost } = await import('../../services/deviceActions');
    vi.mocked(fetchAllDevices).mockResolvedValue({
      data: [
        { ...rawDevice(DEV_1, 'host-alpha'), linkGroupId: 'g-vm', linkGroupRole: 'host' },
        rawDevice(DEV_2, 'host-beta'),
        rawDevice(DEV_3, 'host-gamma'),
      ],
    } as never);

    render(<DevicesPage />);
    await screen.findByTestId('device-list');
    const fetchCountBefore = vi.mocked(fetchAllDevices).mock.calls.length;
    fireEvent.click(screen.getByTestId('bulk-link-vm-host'));

    await waitFor(() => expect(linkPatchCalls()).toHaveLength(1));
    // Success refetches the fleet so the new guest nests under its host.
    await waitFor(() => expect(vi.mocked(fetchAllDevices).mock.calls.length).toBeGreaterThan(fetchCountBefore));
    const [url, init] = linkPatchCalls()[0]!;
    expect(url).toBe('/devices/link-groups/g-vm');
    expect(JSON.parse(String(init!.body))).toEqual({ addDeviceIds: [DEV_2, DEV_3] });
    expect(linkDevicesVmHost).not.toHaveBeenCalled();
    // The host is fixed by the group — no picker offering a contradicting choice.
    expect(screen.queryByTestId('vm-host-modal')).toBeNull();
  });

  it('link-multiboot with an existing profile + an unlinked device PATCHes addDeviceIds', async () => {
    const { linkDevicesMultiboot } = await import('../../services/deviceActions');
    vi.mocked(fetchAllDevices).mockResolvedValue({
      data: [
        { ...rawDevice(DEV_1, 'host-alpha'), linkGroupId: 'g-mb', linkGroupRole: null },
        { ...rawDevice(DEV_2, 'host-beta'), linkGroupId: 'g-mb', linkGroupRole: null },
        rawDevice(DEV_3, 'host-gamma'),
      ],
    } as never);

    render(<DevicesPage />);
    await screen.findByTestId('device-list');
    fireEvent.click(screen.getByTestId('bulk-link-multiboot'));

    await waitFor(() => expect(linkPatchCalls()).toHaveLength(1));
    const [url, init] = linkPatchCalls()[0]!;
    expect(url).toBe('/devices/link-groups/g-mb');
    expect(JSON.parse(String(init!.body))).toEqual({ addDeviceIds: [DEV_3] });
    expect(linkDevicesMultiboot).not.toHaveBeenCalled();
  });

  it('link-multiboot on a fresh selection still creates the group', async () => {
    const { linkDevicesMultiboot } = await import('../../services/deviceActions');
    vi.mocked(linkDevicesMultiboot).mockResolvedValue({ id: 'g-new' } as never);

    render(<DevicesPage />);
    await screen.findByTestId('device-list');
    fireEvent.click(screen.getByTestId('bulk-link-multiboot'));

    await waitFor(() => expect(linkDevicesMultiboot).toHaveBeenCalledWith([DEV_1, DEV_2, DEV_3]));
    expect(linkPatchCalls()).toHaveLength(0);
  });

  it('a selection spanning two groups errors by device NAME and sends nothing', async () => {
    const { linkDevicesVmHost } = await import('../../services/deviceActions');
    const { showToast } = await import('../shared/Toast');
    vi.mocked(fetchAllDevices).mockResolvedValue({
      data: [
        { ...rawDevice(DEV_1, 'host-alpha'), linkGroupId: 'g-1', linkGroupRole: 'host' },
        { ...rawDevice(DEV_2, 'host-beta'), linkGroupId: 'g-2', linkGroupRole: 'host' },
        rawDevice(DEV_3, 'host-gamma'),
      ],
    } as never);

    render(<DevicesPage />);
    await screen.findByTestId('device-list');
    fireEvent.click(screen.getByTestId('bulk-link-vm-host'));

    await waitFor(() => {
      expect(vi.mocked(showToast)).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'error', message: expect.stringMatching(/host-alpha.*host-beta/) }),
      );
    });
    const message = vi.mocked(showToast).mock.calls.at(-1)![0].message;
    expect(message).not.toContain(DEV_1);
    expect(linkPatchCalls()).toHaveLength(0);
    expect(linkDevicesVmHost).not.toHaveBeenCalled();
    expect(screen.queryByTestId('vm-host-modal')).toBeNull();
  });

  it('link-vm-host onto a multiboot group is refused with the multi-boot message, by name', async () => {
    const { showToast } = await import('../shared/Toast');
    vi.mocked(fetchAllDevices).mockResolvedValue({
      data: [
        { ...rawDevice(DEV_1, 'host-alpha'), linkGroupId: 'g-mb', linkGroupRole: null },
        rawDevice(DEV_2, 'host-beta'),
        rawDevice(DEV_3, 'host-gamma'),
      ],
    } as never);

    render(<DevicesPage />);
    await screen.findByTestId('device-list');
    fireEvent.click(screen.getByTestId('bulk-link-vm-host'));

    await waitFor(() => {
      expect(vi.mocked(showToast)).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'error', message: expect.stringMatching(/multi-boot profiles: host-alpha/) }),
      );
    });
    expect(linkPatchCalls()).toHaveLength(0);
  });

  it('link-multiboot over devices all in the group already says there is nothing to add', async () => {
    const { linkDevicesMultiboot } = await import('../../services/deviceActions');
    const { showToast } = await import('../shared/Toast');
    vi.mocked(fetchAllDevices).mockResolvedValue({
      data: [
        { ...rawDevice(DEV_1, 'host-alpha'), linkGroupId: 'g-mb', linkGroupRole: null },
        { ...rawDevice(DEV_2, 'host-beta'), linkGroupId: 'g-mb', linkGroupRole: null },
        { ...rawDevice(DEV_3, 'host-gamma'), linkGroupId: 'g-mb', linkGroupRole: null },
      ],
    } as never);

    render(<DevicesPage />);
    await screen.findByTestId('device-list');
    fireEvent.click(screen.getByTestId('bulk-link-multiboot'));

    await waitFor(() => {
      expect(vi.mocked(showToast)).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'error', message: expect.stringContaining('already in this link group') }),
      );
    });
    expect(linkPatchCalls()).toHaveLength(0);
    expect(linkDevicesMultiboot).not.toHaveBeenCalled();
  });
});

// #2866: the bulk "Deploy software" action used to navigate to /software with
// no state — the selection was lost and the wizard started empty. It must now
// carry the selected device ids in the hash for SoftwareCatalog to consume.
describe('DevicesPage — deploy-software carries the selection via the hash (#2866)', () => {
  it('bulk action navigates to /software#deploy=<ids> with the selected agent devices', async () => {
    render(<DevicesPage />);
    await screen.findByTestId('device-list');

    fireEvent.click(screen.getByTestId('bulk-deploy-software'));

    await waitFor(() => {
      expect(vi.mocked(navigateTo)).toHaveBeenCalledWith(
        `/software#deploy=${[DEV_1, DEV_2, DEV_3].join(',')}`,
      );
    });
  });
});

// #2465: bulk "Reboot Selected" / "Run Script" had no device-status gate, so a
// selection containing DECOMMISSIONED devices fired agent commands the API
// refuses outright ("Cannot send commands to a decommissioned device").
//
// The gate is `decommissioned`, NOT `!== 'online'`. That distinction is the
// whole point of this suite and is easy to "fix" back into a bug: agent commands
// are QUEUED (status 'pending', no TTL) and claimed on the device's next
// check-in, so an OFFLINE device really does reboot when it comes back. Filtering
// to online-only would silently discard commands the backend would have honoured.
// The API rejects exactly one status, and these tests pin that boundary.
describe('DevicesPage — bulk agent commands gated on decommissioned only (#2465)', () => {
  // A status filter that INCLUDES decommissioned is what puts retired rows back
  // in reach of a select-all (they're hidden by default, #2251) — that's how
  // they land in a mixed batch in the first place.
  async function renderMixedFleet(ids: string[] = [DEV_1, DEV_2, DEV_3]) {
    const { decodeFilterFromHash } = await import('./filterUrl');
    vi.mocked(decodeFilterFromHash).mockReturnValue({
      operator: 'AND',
      conditions: [{ field: 'status', operator: 'in', value: ['online', 'offline', 'decommissioned'] }],
    } as never);
    vi.mocked(fetchWithAuth).mockImplementation(async (url: string) => {
      if (url.startsWith('/filters/preview')) {
        return jsonResponse({
          data: { totalCount: ids.length, deviceIds: ids, evaluatedAt: new Date().toISOString() },
        });
      }
      return jsonResponse({ data: [] });
    });
    render(<DevicesPage />);
    const list = await screen.findByTestId('device-list');
    await waitFor(() => expect(list.getAttribute('data-device-count')).toBe(String(ids.length)));
    return list;
  }

  // online + offline + decommissioned: the only selection that exercises both
  // sides of the boundary at once.
  function boundaryFleet() {
    vi.mocked(fetchAllDevices).mockResolvedValue({
      data: [
        rawDevice(DEV_1, 'host-alpha'),
        { ...rawDevice(DEV_2, 'host-beta'), status: 'offline' },
        { ...rawDevice(DEV_3, 'host-gamma'), status: 'decommissioned' },
      ],
    } as never);
  }

  it('skips ONLY the decommissioned device and still reboots the offline one', async () => {
    const { sendBulkCommand } = await import('../../services/deviceActions');
    vi.mocked(sendBulkCommand).mockResolvedValue({ commands: [{}, {}], failed: [], skipped: [] } as never);

    boundaryFleet();
    await renderMixedFleet();
    fireEvent.click(screen.getByTestId('bulk-reboot'));

    expect(await screen.findByTestId('confirm-decommissioned-skip')).toBeTruthy();
    expect(vi.mocked(sendBulkCommand)).not.toHaveBeenCalled();
    // Assert the WHOLE sentence, not just the prefix. The tail carries {{eligible}}
    // — the count of machines about to reboot. Wire that to skippedCount by mistake
    // and the dialog says "Continue with the remaining 1 device(s)?" while rebooting
    // 2; a prefix-only match would never notice.
    expect(
      screen.getByText(
        /1 of 3 selected devices are removed and will be skipped.*Continue with the remaining 2 devices\?/i,
      ),
    ).toBeTruthy();

    fireEvent.click(screen.getByTestId('confirm-decommissioned-skip'));
    // #9032: the skip dialog hands off to the verb/org confirm before anything is sent.
    expect(vi.mocked(sendBulkCommand)).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByTestId('confirm-bulk-command'));

    await waitFor(() => expect(vi.mocked(sendBulkCommand)).toHaveBeenCalledTimes(1));
    const [deviceIds, action] = vi.mocked(sendBulkCommand).mock.calls[0];
    expect(action).toBe('reboot');
    // THE load-bearing assertion. The offline device (DEV_2) MUST be targeted:
    // its command queues and runs on reconnect. A regression to an online-only
    // filter drops it here and this is the test that catches it.
    expect([...(deviceIds as string[])].sort()).toEqual([DEV_1, DEV_2].sort());
    expect(deviceIds).not.toContain(DEV_3);
  });

  it('does NOT confirm or filter when the selection is merely online + offline', async () => {
    const { sendBulkCommand } = await import('../../services/deviceActions');
    vi.mocked(sendBulkCommand).mockResolvedValue({ commands: [{}, {}], failed: [], skipped: [] } as never);

    // No decommissioned rows → nothing the API would refuse → no gate at all.
    // An offline device is a perfectly good reboot target.
    vi.mocked(fetchAllDevices).mockResolvedValue({
      data: [
        rawDevice(DEV_1, 'host-alpha'),
        { ...rawDevice(DEV_2, 'host-beta'), status: 'offline' },
      ],
    } as never);
    await renderMixedFleet([DEV_1, DEV_2]);

    fireEvent.click(screen.getByTestId('bulk-reboot'));
    fireEvent.click(await screen.findByTestId('confirm-bulk-command')); // #9032

    await waitFor(() => expect(vi.mocked(sendBulkCommand)).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('confirm-decommissioned-skip')).toBeNull();
    expect([...(vi.mocked(sendBulkCommand).mock.calls[0][0] as string[])].sort()).toEqual(
      [DEV_1, DEV_2].sort(),
    );
  });

  it('sends nothing when the user cancels the decommissioned-skip confirm', async () => {
    const { sendBulkCommand } = await import('../../services/deviceActions');

    boundaryFleet();
    await renderMixedFleet();
    fireEvent.click(screen.getByTestId('bulk-reboot'));
    await screen.findByTestId('confirm-decommissioned-skip');

    fireEvent.click(screen.getByRole('button', { name: /cancel/i }));

    await waitFor(() => expect(screen.queryByTestId('confirm-decommissioned-skip')).toBeNull());
    expect(vi.mocked(sendBulkCommand)).not.toHaveBeenCalled();
  });

  // #5128 W2 — the bulk toast reads `queuedOffline` off the W1 response
  // shape and appends the count via `queuedOfflineTail`. Untested until now:
  // a wrong field name, an off-by-one, or a broken interpolation key would
  // ship silently, and bulk reboot of a partly-offline fleet is a core flow.
  it('bulk toast reports how many of the sent commands were queued for offline devices', async () => {
    const { sendBulkCommand } = await import('../../services/deviceActions');
    const { showToast } = await import('../shared/Toast');
    const { decodeFilterFromHash } = await import('./filterUrl');
    // No advanced filter active — this test targets the whole default fleet
    // (DEV_1/2/3), so canActOnDevices' filter re-check (RMM-QA-153) must not
    // reject DEV_2 against the module default's active filter, which only
    // matches DEV_1/DEV_3.
    vi.mocked(decodeFilterFromHash).mockReturnValue(null);
    vi.mocked(sendBulkCommand).mockResolvedValue({
      commands: [{}, {}, {}],
      failed: [],
      skipped: [],
      queuedOffline: [DEV_2, DEV_3],
    } as never);

    render(<DevicesPage />);
    await screen.findByTestId('device-list');
    fireEvent.click(screen.getByTestId('bulk-reboot'));
    fireEvent.click(await screen.findByTestId('confirm-bulk-command')); // #9032

    await waitFor(() => {
      const messages = vi.mocked(showToast).mock.calls.map(c => c[0].message ?? '');
      expect(messages.some(m => /2 queued for offline devices/i.test(m))).toBe(true);
    });
  });

  it('bulk toast omits the queued-offline clause when nothing was queued', async () => {
    const { sendBulkCommand } = await import('../../services/deviceActions');
    const { showToast } = await import('../shared/Toast');
    const { decodeFilterFromHash } = await import('./filterUrl');
    // No advanced filter active — see the sibling "reports how many" test
    // above for why this must not inherit the module default's active filter.
    vi.mocked(decodeFilterFromHash).mockReturnValue(null);
    vi.mocked(sendBulkCommand).mockResolvedValue({
      commands: [{}, {}, {}],
      failed: [],
      skipped: [],
      queuedOffline: [],
    } as never);

    render(<DevicesPage />);
    await screen.findByTestId('device-list');
    fireEvent.click(screen.getByTestId('bulk-reboot'));
    fireEvent.click(await screen.findByTestId('confirm-bulk-command')); // #9032

    await waitFor(() => expect(vi.mocked(sendBulkCommand)).toHaveBeenCalledTimes(1));
    const messages = vi.mocked(showToast).mock.calls.map(c => c[0].message ?? '');
    expect(messages.some(m => /queued for offline devices/i.test(m))).toBe(false);
  });

  // #9032: every bulk agent command asks first, with the verb, the count split
  // by online/queued, and the org(s) it will hit.
  describe('bulk command confirm (#9032)', () => {
    async function selectFleet() {
      const { sendBulkCommand, requestBulkWakeCommand } = await import('../../services/deviceActions');
      vi.mocked(sendBulkCommand).mockResolvedValue({ commands: [{}, {}], failed: [], skipped: [] } as never);
      vi.mocked(requestBulkWakeCommand).mockResolvedValue(jsonResponse({ succeeded: [], failed: [] }));
      vi.mocked(fetchAllDevices).mockResolvedValue({
        data: [
          rawDevice(DEV_1, 'host-alpha'),
          { ...rawDevice(DEV_2, 'host-beta'), status: 'offline' },
        ],
      } as never);
      await renderMixedFleet([DEV_1, DEV_2]);
      return { sendBulkCommand, requestBulkWakeCommand };
    }

    it('reboot asks first, names verb + online/queued split, and sends nothing until confirmed', async () => {
      const { sendBulkCommand } = await selectFleet();
      fireEvent.click(screen.getByTestId('bulk-reboot'));
      const confirm = await screen.findByTestId('confirm-bulk-command');
      expect(vi.mocked(sendBulkCommand)).not.toHaveBeenCalled();
      const dialog = screen.getByRole('dialog');
      expect(dialog.textContent).toMatch(/Reboot/);
      expect(dialog.textContent).toMatch(/2 device/);
      expect(dialog.textContent).toMatch(/1 online now/);
      expect(dialog.textContent).toMatch(/1 queued for next check-in/);
      fireEvent.click(confirm);
      await waitFor(() => expect(vi.mocked(sendBulkCommand)).toHaveBeenCalledTimes(1));
    });

    it.each([
      ['bulk-reboot', 'Reboot'],
      ['bulk-wake', 'Wake'],
      ['bulk-maintenance-off', 'End maintenance'],
    ])('%s dialog names the verb and the org', async (testId, verb) => {
      await selectFleet();
      fireEvent.click(screen.getByTestId(testId));
      await screen.findByTestId('confirm-bulk-command');
      const text = screen.getByRole('dialog').textContent ?? '';
      expect(text).toContain(verb);
      expect(text).toMatch(/in Org One|in org-1|in the selected organization/);
      if (testId !== 'bulk-reboot') expect(text).not.toMatch(/online now/);
    });

    it('lists every org when the selection spans organizations', async () => {
      const { sendBulkCommand } = await import('../../services/deviceActions');
      vi.mocked(sendBulkCommand).mockResolvedValue({ commands: [{}, {}], failed: [], skipped: [] } as never);
      vi.mocked(fetchAllDevices).mockResolvedValue({
        data: [
          { ...rawDevice(DEV_1, 'host-alpha'), orgId: 'org-a' },
          { ...rawDevice(DEV_2, 'host-beta'), orgId: 'org-b' },
        ],
      } as never);
      await renderMixedFleet([DEV_1, DEV_2]);
      fireEvent.click(screen.getByTestId('bulk-reboot'));
      await screen.findByTestId('confirm-bulk-command');
      expect(screen.getByRole('dialog').textContent).toMatch(/across 2 organizations \(.*org-a.*org-b.*\)/);
      expect(vi.mocked(sendBulkCommand)).not.toHaveBeenCalled();
    });

    it('every confirm-required action has a verb in the en locale', async () => {
      const { CONFIRM_REQUIRED_BULK_COMMANDS } = await import('./bulkActionGating');
      const en = (await import('../../locales/en/devices.json')).default as any;
      for (const a of CONFIRM_REQUIRED_BULK_COMMANDS) {
        const key = a === 'maintenance-off' ? 'maintenanceOff' : a;
        expect(en.devicesPage.confirmBulkCommand.verbs[key], a).toBeTruthy();
      }
    });

    it('cancel sends nothing', async () => {
      const { sendBulkCommand } = await selectFleet();
      fireEvent.click(screen.getByTestId('bulk-reboot'));
      await screen.findByTestId('confirm-bulk-command');
      fireEvent.click(screen.getByRole('button', { name: /cancel/i }));
      await waitFor(() => expect(screen.queryByTestId('confirm-bulk-command')).toBeNull());
      expect(vi.mocked(sendBulkCommand)).not.toHaveBeenCalled();
    });

    it('wake asks first', async () => {
      const { requestBulkWakeCommand } = await selectFleet();
      fireEvent.click(screen.getByTestId('bulk-wake'));
      const confirm = await screen.findByTestId('confirm-bulk-command');
      expect(vi.mocked(requestBulkWakeCommand)).not.toHaveBeenCalled();
      fireEvent.click(confirm);
      await waitFor(() => expect(vi.mocked(requestBulkWakeCommand)).toHaveBeenCalledTimes(1));
    });

    it('maintenance-off asks first', async () => {
      const { exitMaintenanceMode } = await import('../../services/deviceActions');
      await selectFleet();
      fireEvent.click(screen.getByTestId('bulk-maintenance-off'));
      const confirm = await screen.findByTestId('confirm-bulk-command');
      expect(vi.mocked(exitMaintenanceMode)).not.toHaveBeenCalled();
      fireEvent.click(confirm);
      await waitFor(() => expect(vi.mocked(exitMaintenanceMode)).toHaveBeenCalled());
    });
  });

  it('refuses outright when EVERY selected device is decommissioned', async () => {
    const { sendBulkCommand } = await import('../../services/deviceActions');
    const { showToast } = await import('../shared/Toast');
    vi.mocked(fetchAllDevices).mockResolvedValue({
      data: [
        { ...rawDevice(DEV_1, 'host-alpha'), status: 'decommissioned' },
        { ...rawDevice(DEV_2, 'host-beta'), status: 'decommissioned' },
      ],
    } as never);
    await renderMixedFleet([DEV_1, DEV_2]);

    fireEvent.click(screen.getByTestId('bulk-reboot'));

    await waitFor(() => {
      const messages = vi.mocked(showToast).mock.calls.map(c => c[0].message ?? '');
      expect(messages.some(m => /all 2 selected devices are already removed/i.test(m))).toBe(true);
    });
    expect(screen.queryByTestId('confirm-decommissioned-skip')).toBeNull();
    expect(vi.mocked(sendBulkCommand)).not.toHaveBeenCalled();
  });

  it('narrows bulk Run Script past the decommissioned device, keeping the offline one', async () => {
    const { executeScript } = await import('../../services/deviceActions');
    vi.mocked(executeScript).mockResolvedValue({
      requestId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      status: 'queued',
      targets: [DEV_1, DEV_2].map((requestedDeviceId, index) => ({
        requestedDeviceId,
        admission: 'admitted' as const,
        executionId: `execution-${index + 1}`,
      })),
    } as never);

    boundaryFleet();
    await renderMixedFleet();
    fireEvent.click(screen.getByTestId('bulk-run-script'));

    // Skip is disclosed BEFORE the user invests in choosing a script.
    fireEvent.click(await screen.findByTestId('confirm-decommissioned-skip'));
    fireEvent.click(await screen.findByTestId('pick-script'));
    fireEvent.click(await screen.findByTestId('confirm-fleet-action'));

    await waitFor(() => expect(vi.mocked(executeScript)).toHaveBeenCalledTimes(1));
    const [, deviceIds] = vi.mocked(executeScript).mock.calls[0];
    // Offline device still gets the script — it runs on reconnect.
    expect([...(deviceIds as string[])].sort()).toEqual([DEV_1, DEV_2].sort());
  });

  // #3987 fix wave: bulk Remove ("decommission") was the one action exempted
  // from this gate — reasoning "retiring dead machines IS the use case" — which
  // is true for OFFLINE devices but not for ones that are ALREADY removed.
  // bulkDecommissionDevices fires one DELETE /devices/:id per selected device,
  // and the API 400s "Device is already decommissioned" for an already-removed
  // one, so an ungated mixed/all-removed selection fired doomed requests.
  it('bulk Remove: skips the already-removed device and still removes the offline one', async () => {
    const { bulkDecommissionDevices } = await import('../../services/deviceActions');
    vi.mocked(bulkDecommissionDevices).mockResolvedValue({ succeeded: 2, failed: [] } as never);

    boundaryFleet();
    await renderMixedFleet();
    fireEvent.click(screen.getByTestId('bulk-decommission'));

    expect(await screen.findByTestId('confirm-decommissioned-skip')).toBeTruthy();
    expect(vi.mocked(bulkDecommissionDevices)).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('confirm-decommissioned-skip'));

    // #3987: the skip gate hands off to the agent-choice dialog, which is what
    // actually fires the batch.
    fireEvent.click(await screen.findByTestId('confirm-bulk-remove'));

    await waitFor(() => expect(vi.mocked(bulkDecommissionDevices)).toHaveBeenCalledTimes(1));
    // DEV_3 (already decommissioned) must NOT be re-submitted — that's the
    // doomed request the API 400s. DEV_2 (offline) IS a legitimate target:
    // retiring a dead machine is still the use case.
    const submitted = vi.mocked(bulkDecommissionDevices).mock.calls[0][0] as Array<{ id: string; hostname: string }>;
    expect([...submitted.map(d => d.id)].sort()).toEqual([DEV_1, DEV_2].sort());
  });

  it('bulk Remove: refuses outright when EVERY selected device is already removed', async () => {
    const { bulkDecommissionDevices } = await import('../../services/deviceActions');
    const { showToast } = await import('../shared/Toast');
    vi.mocked(fetchAllDevices).mockResolvedValue({
      data: [
        { ...rawDevice(DEV_1, 'host-alpha'), status: 'decommissioned' },
        { ...rawDevice(DEV_2, 'host-beta'), status: 'decommissioned' },
      ],
    } as never);
    await renderMixedFleet([DEV_1, DEV_2]);

    fireEvent.click(screen.getByTestId('bulk-decommission'));

    await waitFor(() => {
      const messages = vi.mocked(showToast).mock.calls.map(c => c[0].message ?? '');
      expect(messages.some(m => /all 2 selected devices are already removed/i.test(m))).toBe(true);
    });
    expect(screen.queryByTestId('confirm-decommissioned-skip')).toBeNull();
    expect(vi.mocked(bulkDecommissionDevices)).not.toHaveBeenCalled();
  });

  // #3987 fix wave 2: a partial-failure batch previously collapsed into a bare
  // "Bulk Remove Failed" — the user couldn't tell how many succeeded, which
  // devices failed, or why. Assert the toast now names both counts and the
  // failed hostnames.
  it('bulk Remove: partial failure names both counts and the failed device', async () => {
    const { bulkDecommissionDevices } = await import('../../services/deviceActions');
    const { showToast } = await import('../shared/Toast');
    vi.mocked(fetchAllDevices).mockResolvedValue({
      data: [
        { ...rawDevice(DEV_1, 'host-alpha'), status: 'online' },
        { ...rawDevice(DEV_2, 'host-beta'), status: 'online' },
      ],
    } as never);
    vi.mocked(bulkDecommissionDevices).mockResolvedValue({
      succeeded: 1,
      failed: [{ id: DEV_2, hostname: 'host-beta' }],
    } as never);
    await renderMixedFleet([DEV_1, DEV_2]);

    fireEvent.click(screen.getByTestId('bulk-decommission'));
    fireEvent.click(await screen.findByTestId('confirm-bulk-remove'));

    await waitFor(() => expect(vi.mocked(bulkDecommissionDevices)).toHaveBeenCalledTimes(1));
    await waitFor(() => {
      const messages = vi.mocked(showToast).mock.calls.map(c => c[0].message ?? '');
      expect(messages.some(m => /1/.test(m) && /host-beta/.test(m))).toBe(true);
      // #9037: plural key resolves with `count` (a stale `succeeded:` would
      // leave "{{count}}" or the raw key in the toast).
      expect(messages).toContain('1 device removed; 1 failed: host-beta');
    });
  });

  // Queued commands can fire at devices with no connected agent. A 201 there
  // means "a row was inserted", NOT "the machine rebooted" — there is no dispatch
  // step, and staleCommandReaper flips it to failed ~30min later with nothing
  // notifying the user. A flat "sent" toast would therefore be a false success,
  // so the copy must name the queue.
  describe('single-device command toast tells the truth about delivery (#2630)', () => {
    // #5128 W2 — the toast now reads the dispatch core's own `delivery`
    // outcome (and `deliverBy` for the expiry clause) off the response,
    // rather than inferring from the pre-request device.status snapshot.
    // `delivered` defaults to the device's status ONLY as a realistic stand-in
    // for what the real API would answer; a case can override it to exercise
    // the response independent of status (e.g. a device that came online
    // between page load and click).
    async function rebootDeviceWithStatus(
      status: string,
      opts: {
        delivered?: boolean;
        deliverBy?: string | null;
        // Raw override for the 'queued_live' outcome — the device IS online,
        // only the immediate socket push missed (no live session,
        // preferHeartbeat); distinct from both 'delivered' and
        // 'queued_offline'. Takes precedence over `delivered` when set.
        delivery?: 'delivered' | 'queued_offline' | 'queued_live' | 'cancelled';
        cancelReason?: string;
      } = {},
    ) {
      const { sendDeviceCommand } = await import('../../services/deviceActions');
      const { showToast } = await import('../shared/Toast');
      const delivered = opts.delivered ?? status === 'online';
      // `?? ` would treat an explicit `deliverBy: null` override the same as
      // "not provided" (both are nullish) — check membership instead so the
      // no-expiry test case actually gets null through.
      const deliverBy = delivered ? null : ('deliverBy' in opts ? opts.deliverBy! : '2026-09-08T00:00:00.000Z');
      vi.mocked(sendDeviceCommand).mockResolvedValue({
        id: 'cmd-1',
        deviceId: DEV_1,
        type: 'reboot',
        status: 'pending',
        createdAt: '2026-09-01T00:00:00.000Z',
        delivery: opts.delivery ?? (delivered ? 'delivered' : 'queued_offline'),
        deliverBy,
        ...(opts.cancelReason ? { cancelReason: opts.cancelReason } : {}),
      } as never);

      vi.mocked(fetchAllDevices).mockResolvedValue({
        data: [{ ...rawDevice(DEV_1, 'host-alpha'), status }],
      } as never);

      render(<DevicesPage />);
      fireEvent.click(await screen.findByTestId(`row-reboot-${DEV_1}`));

      // #3698: the row action is confirm-gated now, matching the device detail
      // page. Nothing may reach the API until the operator confirms.
      expect(vi.mocked(sendDeviceCommand)).not.toHaveBeenCalled();
      fireEvent.click(await screen.findByTestId('confirm-device-action'));

      await waitFor(() => expect(vi.mocked(sendDeviceCommand)).toHaveBeenCalledTimes(1));
      return vi.mocked(showToast).mock.calls.map(c => c[0]);
    }

    // #3698: the reason this issue existed — the list fired immediately while
    // the detail page confirmed. Pin both halves of the gate.
    it('does not queue anything until the confirm is accepted', async () => {
      const { sendDeviceCommand } = await import('../../services/deviceActions');
      vi.mocked(sendDeviceCommand).mockResolvedValue({ command: {} } as never);
      vi.mocked(fetchAllDevices).mockResolvedValue({
        data: [{ ...rawDevice(DEV_1, 'host-alpha'), status: 'online' }],
      } as never);

      render(<DevicesPage />);
      fireEvent.click(await screen.findByTestId(`row-reboot-${DEV_1}`));

      // The dialog names the machine, so a mis-click on a dense list is
      // recoverable rather than merely delayed.
      expect(await screen.findByText(/host-alpha/)).toBeTruthy();
      expect(vi.mocked(sendDeviceCommand)).not.toHaveBeenCalled();
    });

    // #3698 follow-up: the gate lives on the shared handler, so the GRID card
    // inherits it. Todd flagged this path as gated-but-untested on review.
    it('grid card reboot is confirm-gated on the same terms as the list row', async () => {
      const { sendDeviceCommand } = await import('../../services/deviceActions');
      vi.mocked(sendDeviceCommand).mockResolvedValue({ command: {} } as never);
      vi.mocked(fetchAllDevices).mockResolvedValue({
        data: [{ ...rawDevice(DEV_1, 'host-alpha'), status: 'online' }],
      } as never);

      render(<DevicesPage />);
      fireEvent.click(await screen.findByLabelText('Grid view'));
      fireEvent.click(await screen.findByTestId(`card-reboot-${DEV_1}`));

      expect(vi.mocked(sendDeviceCommand)).not.toHaveBeenCalled();
      fireEvent.click(await screen.findByTestId('confirm-device-action'));
      await waitFor(() => expect(vi.mocked(sendDeviceCommand)).toHaveBeenCalledTimes(1));
      expect(vi.mocked(sendDeviceCommand)).toHaveBeenCalledWith(DEV_1, 'reboot');
    });

    it('a cancelled result reports an error toast with the reason, never "sent"', async () => {
      const toasts = await rebootDeviceWithStatus('online', { delivery: 'cancelled', cancelReason: 'device_moved_org', deliverBy: null });
      expect(toasts.find(c => c.type === 'success')).toBeUndefined();
      const error = toasts.find(c => c.type === 'error');
      expect(error?.message).toMatch(/not sent to host-alpha/i);
      expect(error?.message).toContain('device_moved_org');
    });

    it('online device: reports the command as sent, naming the device', async () => {
      const toasts = await rebootDeviceWithStatus('online');
      const success = toasts.find(c => c.type === 'success');
      expect(success?.message).toMatch(/sent to host-alpha/i);
      expect(success?.message).not.toMatch(/runs when the device is online/i);
    });

    it.each(['offline', 'maintenance', 'quarantined', 'updating', 'pending'])(
      '%s device: reports the runs-when-online copy with its expiry, never a bare "sent"',
      async (status) => {
        const toasts = await rebootDeviceWithStatus(status);
        const success = toasts.find(c => c.type === 'success');
        expect(success?.message).toMatch(/runs when the device is online/i);
        expect(success?.message).not.toMatch(/sent to/i);
      },
    );

    // #5128 W2 regression: 'queued_live' means the device IS online — only
    // the immediate socket push missed (no live session, preferHeartbeat),
    // so the next heartbeat (seconds away) claims it. A `!== 'delivered'`
    // check would misreport this as "runs when the device is online",
    // telling the operator an online device is offline.
    it('a queued_live result (device online, immediate push missed) reports "sent", not "runs when online"', async () => {
      const toasts = await rebootDeviceWithStatus('online', { delivery: 'queued_live', deliverBy: null });
      const success = toasts.find(c => c.type === 'success');
      expect(success?.message).toMatch(/sent to host-alpha/i);
      expect(success?.message).not.toMatch(/runs when the device is online/i);
    });

    // #5128 W2 — a queued command that carries no deliverBy (a legacy row,
    // or a policy that never sets a TTL) falls back to the no-expiry copy
    // rather than rendering a literal "undefined" date.
    it('a queued command with no deliverBy omits the expiry clause', async () => {
      const toasts = await rebootDeviceWithStatus('offline', { deliverBy: null });
      const success = toasts.find(c => c.type === 'success');
      expect(success?.message).toBe('Runs when the device is online');
    });

    // `delivery` is the dispatch core's own outcome, not a re-derivation of
    // device.status — a device that reconnected between page load and click
    // must still report "sent", even though the row's cached status is stale.
    it('trusts the response delivery outcome over a stale device.status snapshot', async () => {
      const toasts = await rebootDeviceWithStatus('offline', { delivered: true });
      const success = toasts.find(c => c.type === 'success');
      expect(success?.message).toMatch(/sent to host-alpha/i);
    });
  });

  // Every non-decommissioned status is queueable, so ALL of them must survive the
  // gate. This is the class a future "tighten it up" change would quietly break:
  // maintenance/updating/quarantined/pending look un-runnable, but the API takes
  // their commands and the agent claims them on its next check-in. Mirrors the
  // row-menu cases in DeviceList.test.tsx.
  it.each(['maintenance', 'updating', 'quarantined', 'pending'])(
    'keeps a %s device in the batch — its command queues like any other',
    async (status) => {
      const { sendBulkCommand } = await import('../../services/deviceActions');
      vi.mocked(sendBulkCommand).mockResolvedValue({ commands: [{}, {}], failed: [], skipped: [] } as never);

      vi.mocked(fetchAllDevices).mockResolvedValue({
        data: [
          rawDevice(DEV_1, 'host-alpha'),
          { ...rawDevice(DEV_2, 'host-beta'), status },
        ],
      } as never);
      await renderMixedFleet([DEV_1, DEV_2]);

      fireEvent.click(screen.getByTestId('bulk-reboot'));
      fireEvent.click(await screen.findByTestId('confirm-bulk-command')); // #9032

      // No confirm — nothing here is decommissioned, so nothing is being skipped.
      await waitFor(() => expect(vi.mocked(sendBulkCommand)).toHaveBeenCalledTimes(1));
      expect(screen.queryByTestId('confirm-decommissioned-skip')).toBeNull();
      expect([...(vi.mocked(sendBulkCommand).mock.calls[0][0] as string[])].sort()).toEqual(
        [DEV_1, DEV_2].sort(),
      );
    },
  );

  it('does not skip or gate bulk Wake on device status — it exists precisely to reach devices that are not running (confirm only, #9032)', async () => {
    const { requestBulkWakeCommand } = await import('../../services/deviceActions');
    vi.mocked(requestBulkWakeCommand).mockResolvedValue(jsonResponse({ succeeded: [], failed: [] }));

    boundaryFleet();
    await renderMixedFleet();
    fireEvent.click(screen.getByTestId('bulk-wake'));
    fireEvent.click(await screen.findByTestId('confirm-bulk-command')); // #9032

    await waitFor(() => expect(vi.mocked(requestBulkWakeCommand)).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('confirm-decommissioned-skip')).toBeNull();
    expect([...(vi.mocked(requestBulkWakeCommand).mock.calls[0][0] as string[])].sort()).toEqual(
      [DEV_1, DEV_2, DEV_3].sort(),
    );
  });

  // #10838 W02: bulk Wake sends only devices the server said may show Wake.
  describe('bulk wake policy gating (#10838)', () => {
    const hiddenWake = { show: false, mode: 'verified', state: 'not_configured', testWakeAllowed: false, flaggedTimeouts: false };
    async function renderWithHiddenWake() {
      const { requestBulkWakeCommand } = await import('../../services/deviceActions');
      vi.mocked(requestBulkWakeCommand).mockResolvedValue(jsonResponse({ succeeded: [{ deviceId: DEV_1 }], failed: [] }));
      vi.mocked(fetchAllDevices).mockResolvedValue({
        data: [
          { ...rawDevice(DEV_1, 'host-alpha'), status: 'offline' },
          { ...rawDevice(DEV_2, 'host-beta'), status: 'offline', wakeAvailability: hiddenWake },
          { ...rawDevice(DEV_3, 'host-gamma'), status: 'offline', wakeAvailability: hiddenWake },
        ],
      } as never);
      await renderMixedFleet([DEV_1, DEV_2, DEV_3]);
      return requestBulkWakeCommand;
    }

    it('sends only eligible ids and reports how many were skipped for policy', async () => {
      const { showToast } = await import('../shared/Toast');
      const requestBulkWakeCommand = await renderWithHiddenWake();
      vi.mocked(showToast).mockClear();
      fireEvent.click(screen.getByTestId('bulk-wake'));
      fireEvent.click(await screen.findByTestId('confirm-bulk-command'));
      await waitFor(() => expect(vi.mocked(requestBulkWakeCommand)).toHaveBeenCalledTimes(1));
      expect(vi.mocked(requestBulkWakeCommand).mock.calls[0][0]).toEqual([DEV_1]);
      await waitFor(() => {
        const messages = vi.mocked(showToast).mock.calls.map(c => c[0].message ?? '');
        expect(messages.some(m => /2/.test(m) && /policy/i.test(m))).toBe(true);
      });
    });

    it('sends nothing and says so when every selected device is blocked by policy', async () => {
      const { showToast } = await import('../shared/Toast');
      const { requestBulkWakeCommand } = await import('../../services/deviceActions');
      vi.mocked(requestBulkWakeCommand).mockReset();
      vi.mocked(fetchAllDevices).mockResolvedValue({
        data: [
          { ...rawDevice(DEV_1, 'host-alpha'), status: 'offline', wakeAvailability: hiddenWake },
          { ...rawDevice(DEV_2, 'host-beta'), status: 'offline', wakeAvailability: hiddenWake },
          { ...rawDevice(DEV_3, 'host-gamma'), status: 'offline', wakeAvailability: hiddenWake },
        ],
      } as never);
      await renderMixedFleet([DEV_1, DEV_2, DEV_3]);
      vi.mocked(showToast).mockClear();
      fireEvent.click(screen.getByTestId('bulk-wake'));
      fireEvent.click(await screen.findByTestId('confirm-bulk-command'));
      await waitFor(() => {
        const messages = vi.mocked(showToast).mock.calls.map(c => c[0].message ?? '');
        expect(messages.some(m => /3/.test(m) && /policy/i.test(m))).toBe(true);
      });
      expect(vi.mocked(requestBulkWakeCommand)).not.toHaveBeenCalled();
    });

    // A transient lookup failure is not a policy decision: count it apart so
    // the operator is told to retry instead of that policy blocked the wake.
    const lookupFailedWake = { show: false, mode: 'unknown', state: 'lookup_failed', testWakeAllowed: false, flaggedTimeouts: false };

    it('reports lookup-failed devices separately from policy-hidden ones, as retryable', async () => {
      const { showToast } = await import('../shared/Toast');
      const { requestBulkWakeCommand } = await import('../../services/deviceActions');
      vi.mocked(requestBulkWakeCommand).mockResolvedValue(jsonResponse({ succeeded: [{ deviceId: DEV_1 }], failed: [] }));
      vi.mocked(fetchAllDevices).mockResolvedValue({
        data: [
          { ...rawDevice(DEV_1, 'host-alpha'), status: 'offline' },
          { ...rawDevice(DEV_2, 'host-beta'), status: 'offline', wakeAvailability: hiddenWake },
          { ...rawDevice(DEV_3, 'host-gamma'), status: 'offline', wakeAvailability: lookupFailedWake },
        ],
      } as never);
      await renderMixedFleet([DEV_1, DEV_2, DEV_3]);
      vi.mocked(showToast).mockClear();
      fireEvent.click(screen.getByTestId('bulk-wake'));
      fireEvent.click(await screen.findByTestId('confirm-bulk-command'));
      await waitFor(() => expect(vi.mocked(requestBulkWakeCommand)).toHaveBeenCalledTimes(1));
      expect(vi.mocked(requestBulkWakeCommand).mock.calls[0][0]).toEqual([DEV_1]);
      await waitFor(() => {
        const messages = vi.mocked(showToast).mock.calls.map(c => c[0].message ?? '');
        // 1 by policy, 1 could not be checked: never lumped into "2 by policy".
        expect(messages.some(m => /1 skipped by Wake-on-LAN policy/.test(m) && /1 could not be checked/i.test(m))).toBe(true);
      });
    });

    it('sends nothing and says to retry when every selected device failed its policy lookup', async () => {
      const { showToast } = await import('../shared/Toast');
      const { requestBulkWakeCommand } = await import('../../services/deviceActions');
      vi.mocked(requestBulkWakeCommand).mockReset();
      vi.mocked(fetchAllDevices).mockResolvedValue({
        data: [
          { ...rawDevice(DEV_1, 'host-alpha'), status: 'offline', wakeAvailability: lookupFailedWake },
          { ...rawDevice(DEV_2, 'host-beta'), status: 'offline', wakeAvailability: lookupFailedWake },
          { ...rawDevice(DEV_3, 'host-gamma'), status: 'offline', wakeAvailability: lookupFailedWake },
        ],
      } as never);
      await renderMixedFleet([DEV_1, DEV_2, DEV_3]);
      vi.mocked(showToast).mockClear();
      fireEvent.click(screen.getByTestId('bulk-wake'));
      fireEvent.click(await screen.findByTestId('confirm-bulk-command'));
      await waitFor(() => {
        const messages = vi.mocked(showToast).mock.calls.map(c => c[0].message ?? '');
        expect(messages.some(m => /3 could not be checked/i.test(m) && /try again/i.test(m) && !/blocked by Wake-on-LAN policy/.test(m))).toBe(true);
      });
      expect(vi.mocked(requestBulkWakeCommand)).not.toHaveBeenCalled();
    });
  });

  it('sends exactly one bulk command when the confirm button is double-clicked', async () => {
    const { sendBulkCommand } = await import('../../services/deviceActions');
    vi.mocked(sendBulkCommand).mockResolvedValue({ commands: [{}], failed: [], skipped: [] } as never);

    boundaryFleet();
    await renderMixedFleet();
    fireEvent.click(screen.getByTestId('bulk-reboot'));
    fireEvent.click(await screen.findByTestId('confirm-decommissioned-skip'));
    const confirm = await screen.findByTestId('confirm-bulk-command');

    // An impatient double-click on a bulk REBOOT must not reboot the fleet twice.
    //
    // Be precise about what THIS test fences, because it is narrower than it
    // looks: it re-dispatches at a stale reference to a button already detached
    // by the first click, so the second event never reaches React's delegated
    // listener. The unmount is still the only thing it exercises. It stays
    // green with the #3705 latch reverted.
    //
    // In production the latch is the guard that matters, because it also holds
    // when the dialog STAYS mounted — see ConfirmDialog.test.tsx, which drives
    // that case directly. What neither test discriminates is the
    // set-state-before-dispatch ORDER: under React 18 both updates flush
    // together at the end of the handler, so swapping them would still pass.
    fireEvent.click(confirm);
    fireEvent.click(confirm);

    await waitFor(() => expect(vi.mocked(sendBulkCommand)).toHaveBeenCalledTimes(1));
    expect(vi.mocked(sendBulkCommand)).toHaveBeenCalledTimes(1);
  });

  // #3705, the OTHER half of the double-click. The one above proves the same
  // button cannot fire twice. This proves the second press cannot fire
  // something ELSE: confirming tears the portal out, and in a browser that
  // press is hit-tested afterwards against whatever now occupies those
  // coordinates — the bulk bar and the device rows the dialog was centred over.
  //
  // jsdom has no layout, so it cannot pick that target itself; the test hands
  // the press to the bulk Wake button directly, which is what a browser does.
  // What is faithfully modelled is the part that matters: the press arrives
  // carrying detail === 2, because the platform click counter comes from the
  // time and distance between presses, never from the hit-test target.
  it('a double-click on confirm cannot fire an unrelated action underneath', async () => {
    const { sendDeviceCommand, requestBulkWakeCommand } = await import('../../services/deviceActions');
    vi.mocked(sendDeviceCommand).mockResolvedValue({ command: {} } as never);
    vi.mocked(requestBulkWakeCommand).mockResolvedValue(jsonResponse({ succeeded: [], failed: [] }));
    vi.mocked(fetchAllDevices).mockResolvedValue({
      data: [{ ...rawDevice(DEV_1, 'host-alpha'), status: 'online' }],
    } as never);

    render(<DevicesPage />);
    fireEvent.click(await screen.findByTestId(`row-reboot-${DEV_1}`));

    // Press 1 of the double-click: lands on Confirm, unmounts the dialog.
    const confirmBtn = await screen.findByTestId('confirm-device-action');
    fireEvent.mouseDown(confirmBtn, { detail: 1 });
    fireEvent.mouseUp(confirmBtn, { detail: 1 });
    fireEvent.click(confirmBtn, { detail: 1 });
    await waitFor(() => expect(vi.mocked(sendDeviceCommand)).toHaveBeenCalledTimes(1));

    // Press 2, now hit-testing through to the fleet Wake the operator never
    // aimed at. Wake is deliberately UNGATED, so nothing else would stop it.
    const wake = screen.getByTestId('bulk-wake');
    fireEvent.mouseDown(wake, { detail: 2 });
    fireEvent.mouseUp(wake, { detail: 2 });
    fireEvent.click(wake, { detail: 2 });

    expect(vi.mocked(requestBulkWakeCommand)).not.toHaveBeenCalled();
    expect(vi.mocked(sendDeviceCommand)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(sendDeviceCommand)).toHaveBeenCalledWith(DEV_1, 'reboot');
  });
});

// #4009: `decommission` from the row kebab / grid card fired on a single click
// while the device DETAIL page had always confirmed it — the same split-brain
// #3698 set out to remove, left on the one kebab action that pulls a machine out
// of monitoring. Nothing had to be built: the dialog renderer already composes
// `deviceActions.confirm.${action}.*` and those decommission strings already
// shipped for the detail page. Only CONFIRM_REQUIRED_ACTIONS omitted the action,
// which is precisely the kind of one-token regression a test pins cheaply.
//
// Note the 5s undo toast inside runDeviceAction is NOT this gate. It is a
// post-hoc recovery window that a user who has looked away never sees, and it
// was already there while the bug was live.
describe('DevicesPage — decommission from the row/grid kebab is confirm-gated (#4009)', () => {
  beforeEach(() => {
    vi.mocked(fetchAllDevices).mockResolvedValue({
      data: [{ ...rawDevice(DEV_1, 'host-alpha'), status: 'online' }],
    } as never);
  });

  async function mockedDecommission() {
    const { decommissionDevice } = await import('../../services/deviceActions');
    vi.mocked(decommissionDevice).mockResolvedValue(undefined as never);
    return vi.mocked(decommissionDevice);
  }

  async function toastTypes(): Promise<string[]> {
    const { showToast } = await import('../shared/Toast');
    return vi.mocked(showToast).mock.calls.map(c => c[0].type);
  }

  it('row kebab opens the dialog instead of decommissioning, in the detail page\'s own words', async () => {
    const decommissionDevice = await mockedDecommission();

    render(<DevicesPage />);
    fireEvent.click(await screen.findByTestId(`row-decommission-${DEV_1}`));

    // Pre-#4009 this went straight into runDeviceAction, whose decommission
    // branch synchronously raises the undo toast and schedules the API call.
    // Neither may happen before the operator has answered.
    expect(decommissionDevice).not.toHaveBeenCalled();
    expect(await toastTypes()).not.toContain('undo');

    // The SAME component DeviceActions.tsx renders — RemoveDeviceDialog
    // (#3987) — proving the two screens still read identically. The generic
    // deviceActions.confirm.decommission.* copy this used to assert was
    // replaced by the dialog's own removeDialog.* block, which asks the agent
    // question instead of just "are you sure?"; asserting the rendered text is
    // what makes a future divergence between the two screens visible here.
    expect(await screen.findByText('Remove host-alpha?')).toBeTruthy();
    expect(screen.getByTestId('remove-choice-uninstall')).toBeChecked();

    const confirmBtn = await screen.findByTestId('confirm-device-action');
    expect(confirmBtn.textContent).toBe('Remove');
    // DeviceActions.tsx grades decommission `destructive`. ConfirmDialog encodes
    // that as a stop-octagon, not just a colour, so a drift to `warning` here
    // would visibly downgrade the severity on the denser of the two surfaces.
    expect(confirmBtn.className).toContain('bg-destructive');
  });

  it('cancelling the dialog decommissions nothing', async () => {
    const decommissionDevice = await mockedDecommission();

    render(<DevicesPage />);
    fireEvent.click(await screen.findByTestId(`row-decommission-${DEV_1}`));
    await screen.findByTestId('confirm-device-action');

    fireEvent.click(screen.getByRole('button', { name: /cancel/i }));

    await waitFor(() => expect(screen.queryByTestId('confirm-device-action')).toBeNull());
    expect(decommissionDevice).not.toHaveBeenCalled();
    expect(await toastTypes()).not.toContain('undo');
  });

  it('confirming still decommissions the device, undo window and all', async () => {
    const decommissionDevice = await mockedDecommission();

    render(<DevicesPage />);
    fireEvent.click(await screen.findByTestId(`row-decommission-${DEV_1}`));
    const confirmBtn = await screen.findByTestId('confirm-device-action');

    // Only setTimeout is faked: the undo window is a plain 5s timer inside
    // runDeviceAction, and faking Date/microtasks as well would disturb React's
    // own scheduling for the rest of this render.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      fireEvent.click(confirmBtn);
      // The decommission branch runs synchronously up to the timer, so both of
      // these are already settled: gate cleared, nothing sent yet.
      expect(await toastTypes()).toContain('undo');
      expect(decommissionDevice).not.toHaveBeenCalled();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
      });
    } finally {
      vi.useRealTimers();
    }

    expect(decommissionDevice).toHaveBeenCalledTimes(1);
    // #3987: uninstall is the web's default answer, so an untouched dialog
    // still queues the agent teardown.
    expect(decommissionDevice).toHaveBeenCalledWith(DEV_1, { uninstallAgent: true });
  });

  // The gate lives on the shared handleDeviceAction, so the grid card inherits
  // it — the same follow-up Todd flagged as gated-but-untested on #3698.
  //
  // Scope, so this is not read as a clean bill of health for the grid kebab:
  // it proves the CONFIRM gate reaches the card, nothing more. The separate
  // network-class gap this note used to flag — DeviceCard having no
  // deviceClass branch, where DeviceList swaps the whole actions cell for a
  // "View" button — was #4014 and is now fixed. Note that DeviceCard is
  // STUBBED in this file, so no test here can vet the real card's kebab; that
  // lives in DeviceCard.networkClass.test.tsx against the real component.
  it('grid card decommission is gated on the same terms as the list row', async () => {
    const decommissionDevice = await mockedDecommission();

    render(<DevicesPage />);
    fireEvent.click(await screen.findByLabelText('Grid view'));
    fireEvent.click(await screen.findByTestId(`card-decommission-${DEV_1}`));

    expect(decommissionDevice).not.toHaveBeenCalled();
    expect(await screen.findByText('Remove host-alpha?')).toBeTruthy();
  });

  // Deliberate scope boundary (#4009): `restore` is the UNDO of a decommission.
  // Gating it would put a dialog in front of the recovery path, so it stays
  // ungated — pinned here so a future "confirm every lifecycle action" sweep has
  // to argue with a test rather than quietly change the answer.
  it('restore stays ungated — it is the recovery path, not a destructive one', async () => {
    render(<DevicesPage />);
    fireEvent.click(await screen.findByTestId(`row-restore-${DEV_1}`));

    await waitFor(() => expect(restoreCalls()).toEqual([DEV_1]));
    expect(screen.queryByTestId('confirm-device-action')).toBeNull();
  });

  // The API refuses a restore once the partner is at its device limit, with the
  // enrollment refusal body. The operator has to see that reason, not a generic
  // failure — and the device must not be reported as restored.
  it('shows the device-limit refusal when a restore is refused', async () => {
    const { showToast } = await import('../shared/Toast');
    vi.mocked(fetchWithAuth).mockImplementation(async (url: string) => {
      if (url === `/devices/${DEV_1}/restore`) {
        return {
          ok: false,
          status: 403,
          json: async () => ({
            error: 'Device limit reached',
            code: 'DEVICE_LIMIT_REACHED',
            currentDevices: 25,
            maxDevices: 25,
          }),
        } as unknown as Response;
      }
      return jsonResponse({ data: [] });
    });

    render(<DevicesPage />);
    fireEvent.click(await screen.findByTestId(`row-restore-${DEV_1}`));

    await waitFor(() =>
      expect(vi.mocked(showToast)).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'error', message: 'Device limit reached' }),
      ),
    );
    expect(vi.mocked(showToast)).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'success' }),
    );
  });
});

// #4014: the SINGLE-device funnel had no network guard. `handleBulkAction` has
// dropped network rows since #1322, but `handleDeviceAction` — the shared entry
// point behind the list kebab and the grid card — took any
// device it was handed. The real DeviceCard (stubbed in this file) had no
// deviceClass branch at all, so the grid kebab offered Terminal / Run Script /
// Reboot / Settings / Remove for a network-discovered asset, whose id is
// a `discovered_assets.id` and NOT a `devices.id`. The card now collapses to a
// "View" button (pinned against the real component in
// DeviceCard.networkClass.test.tsx); this pins the handler's backstop, so a
// future surface that wires `onAction` cannot silently re-open the hole.
describe('DevicesPage — single-device actions refuse network rows (#4014)', () => {
  beforeEach(openOnAllClasses);
  const NET_1 = '44444444-4444-4444-4444-444444444444';

  beforeEach(async () => {
    const { decodeFilterFromHash } = await import('./filterUrl');
    vi.mocked(decodeFilterFromHash).mockReturnValue(null); // no advanced filter
    vi.mocked(fetchAllDevices).mockResolvedValue({ data: [] } as never);
    vi.mocked(fetchAllNetworkDevices).mockResolvedValue({
      data: [{
        id: NET_1,
        deviceClass: 'network',
        assetType: 'printer',
        hostname: 'Lobby Printer',
        status: 'online',
        lastSeenAt: new Date().toISOString(),
        orgId: 'org-1',
        siteId: 'site-1',
        tags: [],
        ipAddress: '192.168.1.55',
      }],
      total: 1,
      pagesWalked: 1,
    } as never);
  });

  async function toastMessages(): Promise<string[]> {
    const { showToast } = await import('../shared/Toast');
    return vi.mocked(showToast).mock.calls.map(c => c[0].message ?? '');
  }

  it('refuses reboot from the grid card — no command queued on the asset id', async () => {
    const { sendDeviceCommand } = await import('../../services/deviceActions');

    render(<DevicesPage />);
    fireEvent.click(await screen.findByLabelText('Grid view'));
    fireEvent.click(await screen.findByTestId(`card-reboot-${NET_1}`));

    await waitFor(async () => {
      expect(await toastMessages()).toContainEqual(
        expect.stringMatching(/applies to agent devices only/i)
      );
    });
    expect(vi.mocked(sendDeviceCommand)).not.toHaveBeenCalled();
    // Refused outright, NOT merely put behind the #4009 confirm dialog — a
    // dialog here would still end in a 404 once the operator said yes.
    expect(screen.queryByTestId('confirm-device-action')).toBeNull();
  });

  it('refuses decommission from the grid card — no undo toast, no DELETE', async () => {
    const { decommissionDevice } = await import('../../services/deviceActions');
    const { showToast } = await import('../shared/Toast');

    render(<DevicesPage />);
    fireEvent.click(await screen.findByLabelText('Grid view'));
    fireEvent.click(await screen.findByTestId(`card-decommission-${NET_1}`));

    await waitFor(async () => {
      expect(await toastMessages()).toContainEqual(
        expect.stringMatching(/applies to agent devices only/i)
      );
    });
    expect(vi.mocked(decommissionDevice)).not.toHaveBeenCalled();
    expect(screen.queryByTestId('confirm-device-action')).toBeNull();
    // runDeviceAction's decommission branch raises the 5s undo toast the moment
    // it is entered, so its absence proves the branch was never reached.
    expect(vi.mocked(showToast).mock.calls.map(c => c[0].type)).not.toContain('undo');
  });

  it('refuses the same action from the list row kebab (one guard, both surfaces)', async () => {
    const { sendDeviceCommand } = await import('../../services/deviceActions');

    render(<DevicesPage />);
    fireEvent.click(await screen.findByTestId(`row-reboot-${NET_1}`));

    await waitFor(async () => {
      expect(await toastMessages()).toContainEqual(
        expect.stringMatching(/applies to agent devices only/i)
      );
    });
    expect(vi.mocked(sendDeviceCommand)).not.toHaveBeenCalled();
  });

  // The guard is a single early return with no per-action branching, but it
  // sits in front of BOTH the confirm-gated and the ungated paths. reboot and
  // decommission above only exercise the confirm-gated one; these two prove the
  // ungated actions (which reach runDeviceAction directly) are refused as well.
  it('refuses run-script — the script picker never opens on an asset id', async () => {
    render(<DevicesPage />);
    fireEvent.click(await screen.findByLabelText('Grid view'));
    fireEvent.click(await screen.findByTestId(`card-run-script-${NET_1}`));

    await waitFor(async () => {
      expect(await toastMessages()).toContainEqual(
        expect.stringMatching(/applies to agent devices only/i)
      );
    });
    expect(screen.queryByTestId('pick-script')).toBeNull();
  });

  it('refuses edit-details — never opens a device page for an asset id', async () => {
    render(<DevicesPage />);
    fireEvent.click(await screen.findByLabelText('Grid view'));
    fireEvent.click(await screen.findByTestId(`card-edit-details-${NET_1}`));

    await waitFor(async () => {
      expect(await toastMessages()).toContainEqual(
        expect.stringMatching(/applies to agent devices only/i)
      );
    });
    expect(vi.mocked(navigateTo)).not.toHaveBeenCalledWith(expect.stringContaining('#details'));
  });

  it('edit-details opens the device on its Details tab, the one place its record is edited', async () => {
    vi.mocked(fetchAllDevices).mockResolvedValue({
      data: [{ ...rawDevice(DEV_1, 'host-alpha'), status: 'online' }],
    } as never);
    render(<DevicesPage />);
    fireEvent.click(await screen.findByLabelText('Grid view'));
    fireEvent.click(await screen.findByTestId(`card-edit-details-${DEV_1}`));
    await waitFor(() => expect(vi.mocked(navigateTo)).toHaveBeenCalledWith(`/devices/${DEV_1}#details`));
  });

  it('still runs the action for an agent row (the guard is not a blanket block)', async () => {
    const { sendDeviceCommand } = await import('../../services/deviceActions');
    vi.mocked(sendDeviceCommand).mockResolvedValue(undefined as never);
    vi.mocked(fetchAllDevices).mockResolvedValue({
      data: [{ ...rawDevice(DEV_1, 'host-alpha'), status: 'online' }],
    } as never);

    render(<DevicesPage />);
    fireEvent.click(await screen.findByLabelText('Grid view'));
    fireEvent.click(await screen.findByTestId(`card-reboot-${DEV_1}`));

    // reboot is confirm-gated (#4009), so the dialog is the correct next step.
    fireEvent.click(await screen.findByTestId('confirm-device-action'));
    await waitFor(() => {
      expect(vi.mocked(sendDeviceCommand)).toHaveBeenCalledWith(DEV_1, 'reboot');
    });
  });
});


// The #1322 network-row filter and the #2465 decommissioned gate run back-to-back
// over the same selection and had never been exercised TOGETHER. Ordering is
// load-bearing: a network row's id is a discovered_assets.id, not a devices.id,
// and network rows carry status 'online' — so the decommissioned gate would
// happily wave one through into sendBulkCommand if the network filter stopped
// running first.
describe('DevicesPage — network filter + decommissioned gate compose (#1322 × #2465)', () => {
  beforeEach(openOnAllClasses);
  const NET_1 = '44444444-4444-4444-4444-444444444444';

  async function renderFleet(count: string) {
    const { decodeFilterFromHash } = await import('./filterUrl');
    vi.mocked(decodeFilterFromHash).mockReturnValue({
      operator: 'AND',
      conditions: [{ field: 'status', operator: 'in', value: ['online', 'offline', 'decommissioned'] }],
    } as never);
    vi.mocked(fetchWithAuth).mockImplementation(async (url: string) => {
      if (url.startsWith('/filters/preview')) {
        return jsonResponse({
          data: {
            totalCount: 3,
            deviceIds: [DEV_1, DEV_2, DEV_3],
            evaluatedAt: new Date().toISOString(),
          },
        });
      }
      return jsonResponse({ data: [] });
    });
    vi.mocked(fetchAllNetworkDevices).mockResolvedValue({
      data: [{
        id: NET_1,
        deviceClass: 'network',
        assetType: 'printer',
        hostname: 'Lobby Printer',
        status: 'online', // network assets are always 'online' — and agent-less
        lastSeenAt: new Date().toISOString(),
        orgId: 'org-1',
        siteId: 'site-1',
        tags: [],
      }],
      total: 1,
      pagesWalked: 1,
    } as never);
    render(<DevicesPage />);
    const list = await screen.findByTestId('device-list');
    await waitFor(() => expect(list.getAttribute('data-device-count')).toBe(count));
  }

  it('drops the network row AND the decommissioned agent, keeping online + offline', async () => {
    const { sendBulkCommand } = await import('../../services/deviceActions');
    const { showToast } = await import('../shared/Toast');
    vi.mocked(sendBulkCommand).mockResolvedValue({ commands: [{}, {}], failed: [], skipped: [] } as never);

    vi.mocked(fetchAllDevices).mockResolvedValue({
      data: [
        rawDevice(DEV_1, 'host-alpha'),
        { ...rawDevice(DEV_2, 'host-beta'), status: 'offline' },
        { ...rawDevice(DEV_3, 'host-gamma'), status: 'decommissioned' },
      ],
    } as never);
    await renderFleet('4'); // 3 agents + 1 network row

    fireEvent.click(screen.getByTestId('bulk-reboot'));

    // Each drop is disclosed through its own channel: the network row via the
    // #1322 toast, the decommissioned agent via the #2465 confirm.
    const messages = vi.mocked(showToast).mock.calls.map(c => c[0].message ?? '');
    expect(messages.some(m => /network device.*skipped/i.test(m))).toBe(true);
    expect(await screen.findByTestId('confirm-decommissioned-skip')).toBeTruthy();
    // Denominator is the AGENT selection (3), not the raw 4 — the network row is
    // already accounted for by its own toast.
    expect(screen.getByText(/1 of 3 selected devices are removed/i)).toBeTruthy();

    fireEvent.click(screen.getByTestId('confirm-decommissioned-skip'));
    // #9032: the skip dialog hands off to the verb/org confirm before anything is sent.
    expect(vi.mocked(sendBulkCommand)).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByTestId('confirm-bulk-command'));

    await waitFor(() => expect(vi.mocked(sendBulkCommand)).toHaveBeenCalledTimes(1));
    const [deviceIds] = vi.mocked(sendBulkCommand).mock.calls[0];
    expect([...(deviceIds as string[])].sort()).toEqual([DEV_1, DEV_2].sort());
    expect(deviceIds).not.toContain(NET_1); // a printer must never be rebooted
  });
});

// The exemptions in INTENTIONALLY_UNGATED_BULK_ACTIONS are load-bearing: an
// all-offline fleet is the PRIMARY use case for decommission (retiring dead
// machines) and for maintenance flags. A future "these touch devices too, gate
// them" sweep would break exactly this.
describe('DevicesPage — ungated bulk actions still work on an all-offline fleet (#2465)', () => {
  beforeEach(() => {
    vi.mocked(fetchAllDevices).mockResolvedValue({
      data: [
        { ...rawDevice(DEV_1, 'host-alpha'), status: 'offline' },
        { ...rawDevice(DEV_2, 'host-beta'), status: 'offline' },
      ],
    } as never);
  });

  async function renderOfflineFleet() {
    const { decodeFilterFromHash } = await import('./filterUrl');
    vi.mocked(decodeFilterFromHash).mockReturnValue(null);
    render(<DevicesPage />);
    const list = await screen.findByTestId('device-list');
    await waitFor(() => expect(list.getAttribute('data-device-count')).toBe('2'));
  }

  it('decommissions every offline device — no skip gate', async () => {
    const { bulkDecommissionDevices } = await import('../../services/deviceActions');
    vi.mocked(bulkDecommissionDevices).mockResolvedValue({ succeeded: 2, failed: [] } as never);

    await renderOfflineFleet();
    fireEvent.click(screen.getByTestId('bulk-decommission'));

    // #3987: the agent-choice dialog is NOT the #2465 skip gate — it asks what
    // to do with the agent, it does not drop devices from the batch. The
    // exemption this test pins is the absence of `confirm-decommissioned-skip`.
    fireEvent.click(await screen.findByTestId('confirm-bulk-remove'));

    await waitFor(() => expect(vi.mocked(bulkDecommissionDevices)).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('confirm-decommissioned-skip')).toBeNull();
    const submitted = vi.mocked(bulkDecommissionDevices).mock.calls[0][0] as Array<{ id: string; hostname: string }>;
    expect([...submitted.map(d => d.id)].sort()).toEqual([DEV_1, DEV_2].sort());
  });

  // FLIPPED (RMM-QA-176): the loop became one bulk call. The property under
  // test is unchanged — no decommissioned-skip confirm gates an offline fleet,
  // and both offline devices are targeted.
  it('flags every offline device into maintenance — no decommissioned-skip gate', async () => {
    const { bulkEnterMaintenanceMode } = await import('../../services/deviceActions');
    vi.mocked(bulkEnterMaintenanceMode).mockResolvedValue({
      succeeded: [DEV_1, DEV_2].map(deviceId => ({ deviceId, action: 'enable', maintenanceUntil: 'x' })),
      failed: [],
    } as never);

    await renderOfflineFleet();
    fireEvent.click(screen.getByTestId('bulk-maintenance-on'));
    expect(screen.queryByTestId('confirm-decommissioned-skip')).toBeNull();

    const textarea = await screen.findByTestId('maintenance-reason');
    fireEvent.change(textarea, { target: { value: 'scheduled patching' } });
    fireEvent.click(screen.getByTestId('maintenance-submit'));

    await waitFor(() => expect(vi.mocked(bulkEnterMaintenanceMode)).toHaveBeenCalledTimes(1));
    expect([...vi.mocked(bulkEnterMaintenanceMode).mock.calls[0][0].deviceIds].sort()).toEqual(
      [DEV_1, DEV_2].sort(),
    );
  });
});

// Compare bulk action — pure navigation, not an agent command. The 'compare'
// action string is the contract between DeviceList's bulk menu and
// DevicesPage.handleBulkAction (same drift risk as 'link-vm-host' above).
describe('DevicesPage — compare bulk action navigates with selected ids', () => {
  beforeEach(openOnAllClasses);
  it("handles 'compare': navigates to /devices/compare?ids= without any agent call", async () => {
    render(<DevicesPage />);
    await screen.findByTestId('device-list');

    fireEvent.click(screen.getByTestId('bulk-compare'));

    expect(vi.mocked(navigateTo)).toHaveBeenCalledWith(
      `/devices/compare?ids=${DEV_1},${DEV_2},${DEV_3}`,
    );
    // Navigation only — nothing queued against the agents.
    const { sendBulkCommand } = await import('../../services/deviceActions');
    expect(vi.mocked(sendBulkCommand)).not.toHaveBeenCalled();
  });

  it('drops network rows from the compare link (their ids are asset ids)', async () => {
    const NET_1 = '44444444-4444-4444-4444-444444444444';
    vi.mocked(fetchAllNetworkDevices).mockResolvedValue({
      data: [{
        id: NET_1,
        deviceClass: 'network',
        assetType: 'printer',
        hostname: 'lobby-printer',
        status: 'online',
        lastSeenAt: new Date().toISOString(),
        orgId: 'org-1',
        siteId: 'site-1',
        tags: [],
      }],
      total: 1,
      pagesWalked: 1,
    } as never);

    render(<DevicesPage />);
    await screen.findByTestId('device-list');
    await waitFor(() =>
      expect(screen.getByTestId('device-list').getAttribute('data-device-count')).toBe('4'),
    );

    fireEvent.click(screen.getByTestId('bulk-compare'));

    const url = vi.mocked(navigateTo).mock.calls.at(-1)?.[0] as string;
    expect(url.startsWith('/devices/compare?ids=')).toBe(true);
    expect(url).not.toContain(NET_1);
    expect(url).toContain(DEV_1);

    const { showToast } = await import('../shared/Toast');
    expect(vi.mocked(showToast)).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'warning' }),
    );
  });

  it('refuses to navigate when fewer than 2 agent devices survive the network filter', async () => {
    const NET_1 = '44444444-4444-4444-4444-444444444444';
    // 1 agent + 1 network row: passes DeviceList's 2-4 menu gate, but only one
    // comparable device remains after the filter — a 1-device "comparison".
    vi.mocked(fetchAllDevices).mockResolvedValue({
      data: [rawDevice(DEV_1, 'host-alpha')],
    } as never);
    vi.mocked(fetchAllNetworkDevices).mockResolvedValue({
      data: [{
        id: NET_1,
        deviceClass: 'network',
        assetType: 'printer',
        hostname: 'lobby-printer',
        status: 'online',
        lastSeenAt: new Date().toISOString(),
        orgId: 'org-1',
        siteId: 'site-1',
        tags: [],
      }],
      total: 1,
      pagesWalked: 1,
    } as never);

    render(<DevicesPage />);
    await screen.findByTestId('device-list');
    await waitFor(() =>
      expect(screen.getByTestId('device-list').getAttribute('data-device-count')).toBe('2'),
    );

    fireEvent.click(screen.getByTestId('bulk-compare'));

    expect(vi.mocked(navigateTo)).not.toHaveBeenCalled();
    const { showToast } = await import('../shared/Toast');
    expect(vi.mocked(showToast)).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'error', message: expect.stringContaining('at least 2') }),
    );
  });
});

// #4368 was "surface the API's `warning` when the agent could not be reached
// for remote uninstall". #2787 DELETED that warning: the best-effort WS
// uninstall it described is gone, and permanent delete now REFUSES
// (409 UNINSTALL_PENDING) while a durable agent uninstall is still
// collectable, rather than deleting the device and hoping. So there is no
// warning to surface any more, and the toast is unconditionally the success
// one. What is pinned here is that the branch really is gone — not that it
// happens not to fire for the bodies the API sends today.
// #11153: single permanent delete goes through runAction -> fetchWithAuth now.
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

describe('DevicesPage — permanent delete toasts success, with no warning branch (#2787, was #4368)', () => {
  beforeEach(() => {
    vi.mocked(fetchAllDevices).mockResolvedValue({
      data: [{ ...rawDevice(DEV_1, 'host-alpha'), status: 'decommissioned' }],
    } as never);
  });

  async function runPermanentDelete() {
    render(<DevicesPage />);
    fireEvent.click(await screen.findByTestId(`row-permanent-delete-${DEV_1}`));
    // #5023: the kebab only opens the confirm now — the delete and its undo
    // window start from the dialog.
    const confirmBtn = await screen.findByTestId('confirm-device-action');

    // Only setTimeout is faked, and fake timers must be installed BEFORE the
    // confirm — the 5s undo-window timer is scheduled synchronously inside the
    // handler, so installing fake timers after it would leave it running on
    // the real clock.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      fireEvent.click(confirmBtn);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
      });
    } finally {
      vi.useRealTimers();
    }
  }

  it('shows a success toast for the plain { success: true } body the API now returns', async () => {
    const { showToast } = await import('../shared/Toast');
    mockPermanentDelete(jsonResponse({ success: true }));

    await runPermanentDelete();

    const calls = vi.mocked(showToast).mock.calls.map(c => c[0]);
    expect(calls).toContainEqual(
      expect.objectContaining({ type: 'success', message: expect.stringContaining('host-alpha') }),
    );
    expect(calls.some(c => c.type === 'warning')).toBe(false);
  });

  /**
   * The DISCRIMINATING half. Feeding a body that still carries the retired
   * `warning` field proves the branch was removed rather than merely being
   * unreachable with today's payloads — a dead `if` would resurrect the
   * warning toast here and claim an uninstall attempt that no longer exists.
   */
  it('ignores a stray legacy `warning` field instead of resurrecting the old toast', async () => {
    const { showToast } = await import('../shared/Toast');
    mockPermanentDelete(jsonResponse({
      success: true,
      warning: 'The agent could not be reached for remote uninstall.',
    }));

    await runPermanentDelete();

    const calls = vi.mocked(showToast).mock.calls.map(c => c[0]);
    expect(calls.some(c => c.type === 'warning')).toBe(false);
    expect(calls).toContainEqual(expect.objectContaining({ type: 'success' }));
  });

  // Paper cut: the undo toast shown the instant the delete is triggered never
  // named which device was being deleted (locale value was the untranslated
  // "Permanent Deleting" constant, with no {{hostname}} interpolation).
  it('names the device in the initial undo toast', async () => {
    const { showToast } = await import('../shared/Toast');

    render(<DevicesPage />);
    fireEvent.click(await screen.findByTestId(`row-permanent-delete-${DEV_1}`));
    fireEvent.click(await screen.findByTestId('confirm-device-action'));

    const calls = vi.mocked(showToast).mock.calls.map(c => c[0]);
    expect(calls).toContainEqual(
      expect.objectContaining({
        type: 'undo',
        message: expect.stringContaining('host-alpha'),
      }),
    );
  });
});

// #3987 items 2 + 6: every Remove surface asks what should happen to the agent
// and forwards the answer to the API. Before this, the web issued a bodyless
// DELETE, so `uninstallAgent` defaulted to false server-side and every removed
// machine kept a zombie agent heartbeating into a 403.
describe('DevicesPage — Remove asks about the agent (#3987)', () => {
  it('single Remove from the row kebab defaults to uninstall and sends uninstallAgent: true', async () => {
    const { decommissionDevice } = await import('../../services/deviceActions');
    vi.mocked(decommissionDevice).mockResolvedValue({ success: true } as never);
    vi.mocked(fetchAllDevices).mockResolvedValue({
      data: [{ ...rawDevice(DEV_1, 'host-alpha'), status: 'online' }],
    } as never);

    render(<DevicesPage />);
    fireEvent.click(await screen.findByTestId(`row-decommission-${DEV_1}`));

    const uninstallRadio = await screen.findByTestId('remove-choice-uninstall');
    expect(uninstallRadio).toBeChecked();

    // Only setTimeout is faked — the 5s undo window is a plain timer inside
    // runDeviceAction (see the #4009 describe above for why not Date).
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      fireEvent.click(screen.getByTestId('confirm-device-action'));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
      });
    } finally {
      vi.useRealTimers();
    }

    await waitFor(() =>
      expect(vi.mocked(decommissionDevice)).toHaveBeenCalledWith(DEV_1, { uninstallAgent: true }),
    );
  });

  it('single Remove forwards uninstallAgent: false when the operator leaves the agent', async () => {
    const { decommissionDevice } = await import('../../services/deviceActions');
    vi.mocked(decommissionDevice).mockResolvedValue({ success: true } as never);
    vi.mocked(fetchAllDevices).mockResolvedValue({
      data: [{ ...rawDevice(DEV_1, 'host-alpha'), status: 'online' }],
    } as never);

    render(<DevicesPage />);
    fireEvent.click(await screen.findByTestId(`row-decommission-${DEV_1}`));
    fireEvent.click(await screen.findByTestId('remove-choice-leave'));

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      fireEvent.click(screen.getByTestId('confirm-device-action'));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
      });
    } finally {
      vi.useRealTimers();
    }

    await waitFor(() =>
      expect(vi.mocked(decommissionDevice)).toHaveBeenCalledWith(DEV_1, { uninstallAgent: false }),
    );
  });

  it('bulk Remove asks once and forwards the one choice to bulkDecommissionDevices', async () => {
    const { bulkDecommissionDevices } = await import('../../services/deviceActions');
    vi.mocked(bulkDecommissionDevices).mockResolvedValue({ succeeded: 2, failed: [] } as never);
    vi.mocked(fetchAllDevices).mockResolvedValue({
      data: [
        { ...rawDevice(DEV_1, 'host-alpha'), status: 'online' },
        { ...rawDevice(DEV_2, 'host-beta'), status: 'offline' },
      ],
    } as never);
    const { decodeFilterFromHash } = await import('./filterUrl');
    vi.mocked(decodeFilterFromHash).mockReturnValue(null);

    render(<DevicesPage />);
    const list = await screen.findByTestId('device-list');
    await waitFor(() => expect(list.getAttribute('data-device-count')).toBe('2'));

    fireEvent.click(screen.getByTestId('bulk-decommission'));

    // One dialog for the whole selection, bucketed online vs not-currently-online.
    expect(await screen.findByText('Remove 2 devices?')).toBeTruthy();
    expect(screen.getByTestId('remove-dialog-summary').textContent)
      .toBe('1 online, 1 not currently online.');
    expect(vi.mocked(bulkDecommissionDevices)).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('remove-choice-leave'));
    fireEvent.click(screen.getByTestId('confirm-bulk-remove'));

    await waitFor(() => expect(vi.mocked(bulkDecommissionDevices)).toHaveBeenCalledTimes(1));
    expect(vi.mocked(bulkDecommissionDevices).mock.calls[0][1]).toEqual({ uninstallAgent: false });
  });
});

// ---------------------------------------------------------------------------
// #2787 — bulk Restore + async bulk Delete permanently
// ---------------------------------------------------------------------------
describe('DevicesPage — bulk restore and bulk permanent delete (#2787)', () => {
  const removedFleet = () =>
    ({
      data: [
        { ...rawDevice(DEV_1, 'host-alpha'), status: 'decommissioned' },
        { ...rawDevice(DEV_2, 'host-beta'), status: 'decommissioned' },
      ],
    }) as never;

  async function renderWithRemovedFleet() {
    vi.mocked(fetchAllDevices).mockResolvedValue(removedFleet());
    const { decodeFilterFromHash } = await import('./filterUrl');
    vi.mocked(decodeFilterFromHash).mockReturnValue(null);
    render(<DevicesPage />);
    const list = await screen.findByTestId('device-list');
    await waitFor(() => expect(list.getAttribute('data-device-count')).toBe('2'));
  }

  it('bulk Restore calls bulkRestoreDevices with the selected ids and toasts success', async () => {
    const { bulkRestoreDevices } = await import('../../services/deviceActions');
    const { showToast } = await import('../shared/Toast');
    vi.mocked(bulkRestoreDevices).mockResolvedValue({
      succeeded: [
        { deviceId: DEV_1, uninstallAlreadyDispatched: false },
        { deviceId: DEV_2, uninstallAlreadyDispatched: false },
      ],
      failed: [],
    });

    await renderWithRemovedFleet();
    fireEvent.click(screen.getByTestId('bulk-restore'));

    await waitFor(() => expect(vi.mocked(bulkRestoreDevices)).toHaveBeenCalledTimes(1));
    expect(vi.mocked(bulkRestoreDevices).mock.calls[0]![0]).toEqual([DEV_1, DEV_2]);
    await waitFor(() =>
      expect(vi.mocked(showToast)).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'success', message: '2 devices restored' }),
      ),
    );
  });

  it('warns separately when a restored device had already received its uninstall', async () => {
    const { bulkRestoreDevices } = await import('../../services/deviceActions');
    const { showToast } = await import('../shared/Toast');
    vi.mocked(bulkRestoreDevices).mockResolvedValue({
      succeeded: [
        { deviceId: DEV_1, uninstallAlreadyDispatched: true },
        { deviceId: DEV_2, uninstallAlreadyDispatched: false },
      ],
      failed: [],
    });

    await renderWithRemovedFleet();
    fireEvent.click(screen.getByTestId('bulk-restore'));

    // The device row came back, but the MACHINE may already be wiped — a
    // success toast alone would tell the operator everything is fine.
    await waitFor(() =>
      expect(vi.mocked(showToast)).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'warning', message: expect.stringContaining('reinstalled') }),
      ),
    );
  });

  it('names the device-limit refusal when a bulk restore stops at the limit', async () => {
    const { bulkRestoreDevices } = await import('../../services/deviceActions');
    const { showToast } = await import('../shared/Toast');
    vi.mocked(bulkRestoreDevices).mockResolvedValue({
      succeeded: [{ deviceId: DEV_1, uninstallAlreadyDispatched: false }],
      failed: [{ deviceId: DEV_2, code: 'DEVICE_LIMIT_REACHED', message: 'Device limit reached' }],
    });

    await renderWithRemovedFleet();
    fireEvent.click(screen.getByTestId('bulk-restore'));

    await waitFor(() =>
      expect(vi.mocked(showToast)).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'error',
          message: '1 device restored; 1 failed',
          detail: 'Device limit reached',
        }),
      ),
    );
  });

  it('reports a partial bulk-restore failure as an error, not a success', async () => {
    const { bulkRestoreDevices } = await import('../../services/deviceActions');
    const { showToast } = await import('../shared/Toast');
    vi.mocked(bulkRestoreDevices).mockResolvedValue({
      succeeded: [{ deviceId: DEV_1, uninstallAlreadyDispatched: false }],
      failed: [{ deviceId: DEV_2, code: 'NOT_REMOVED', message: 'nope' }],
    });

    await renderWithRemovedFleet();
    fireEvent.click(screen.getByTestId('bulk-restore'));

    await waitFor(() =>
      expect(vi.mocked(showToast)).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'error', message: '1 device restored; 1 failed' }),
      ),
    );
  });

  it('bulk Delete permanently confirms with a typed count, then polls the run to completion', async () => {
    const { startBulkPurge, fetchPurgeRun } = await import('../../services/deviceActions');
    const { showToast } = await import('../shared/Toast');
    vi.mocked(startBulkPurge).mockResolvedValue({ jobId: 'job-1', accepted: 2, rejected: [] });
    vi.mocked(fetchPurgeRun)
      .mockResolvedValueOnce({
        state: 'active',
        progress: { done: 1, total: 2 },
        result: null,
        failedReason: null,
      })
      .mockResolvedValue({
        state: 'completed',
        progress: { done: 2, total: 2 },
        result: { purged: [DEV_1, DEV_2], skipped: [] },
        failedReason: null,
      });

    await renderWithRemovedFleet();
    const fetchesBefore = vi.mocked(fetchAllDevices).mock.calls.length;

    fireEvent.click(screen.getByTestId('bulk-permanent-delete'));

    // Nothing is started by opening the dialog.
    expect(await screen.findByTestId('bulk-purge-count')).toBeInTheDocument();
    expect(vi.mocked(startBulkPurge)).not.toHaveBeenCalled();

    fireEvent.change(screen.getByTestId('bulk-purge-count'), { target: { value: '2' } });

    // Fake timers must be installed BEFORE the confirm: runBulkPurge schedules
    // the FIRST poll tick synchronously after startBulkPurge resolves, and a
    // tick scheduled on the real clock is invisible to advanceTimersByTime.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      fireEvent.click(screen.getByTestId('confirm-bulk-purge'));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(vi.mocked(startBulkPurge)).toHaveBeenCalledWith([DEV_1, DEV_2]);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
      });
    } finally {
      vi.useRealTimers();
    }

    await waitFor(() =>
      expect(vi.mocked(showToast)).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'success', message: '2 devices permanently deleted' }),
      ),
    );
    // The purged rows must leave the list; without a refetch they linger and
    // the next action against them 404s.
    await waitFor(() =>
      expect(vi.mocked(fetchAllDevices).mock.calls.length).toBeGreaterThan(fetchesBefore),
    );
  });

  async function runPurgeToCompletion(result: { purged: string[]; skipped: Array<{ deviceId: string; code: string }> }) {
    const { startBulkPurge, fetchPurgeRun } = await import('../../services/deviceActions');
    vi.mocked(startBulkPurge).mockResolvedValue({ jobId: 'job-1', accepted: 2, rejected: [] });
    vi.mocked(fetchPurgeRun).mockResolvedValue({
      state: 'completed',
      progress: { done: 2, total: 2 },
      result,
      failedReason: null,
    });
    await renderWithRemovedFleet();
    fireEvent.click(screen.getByTestId('bulk-permanent-delete'));
    fireEvent.change(await screen.findByTestId('bulk-purge-count'), { target: { value: '2' } });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      fireEvent.click(screen.getByTestId('confirm-bulk-purge'));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
      });
    } finally {
      vi.useRealTimers();
    }
  }

  it('words a partial bulk purge without repeating "skipped" or nesting parentheses', async () => {
    const { showToast } = await import('../shared/Toast');
    await runPurgeToCompletion({
      purged: [DEV_1],
      skipped: [{ deviceId: DEV_2, code: 'UNINSTALL_NOT_CONFIRMED' }],
    });
    await waitFor(() =>
      expect(vi.mocked(showToast)).toHaveBeenCalledWith({
        type: 'warning',
        message:
          '1 device permanently deleted; 1 skipped because its agent never confirmed the uninstall. Delete it on its own from the device page.',
      }),
    );
  });

  it('words a bulk purge that deleted nothing with the same reason text', async () => {
    const { showToast } = await import('../shared/Toast');
    await runPurgeToCompletion({
      purged: [],
      skipped: [
        { deviceId: DEV_1, code: 'UNINSTALL_NOT_CONFIRMED' },
        { deviceId: DEV_2, code: 'UNINSTALL_NOT_CONFIRMED' },
      ],
    });
    await waitFor(() =>
      expect(vi.mocked(showToast)).toHaveBeenCalledWith({
        type: 'warning',
        message:
          'No device was deleted. 2 skipped because their agents never confirmed the uninstall. Delete them one at a time from the device page.',
      }),
    );
  });

  it('names devices left out at start without claiming anything is already deleted', async () => {
    const { startBulkPurge, fetchPurgeRun } = await import('../../services/deviceActions');
    const { showToast } = await import('../shared/Toast');
    vi.mocked(startBulkPurge).mockResolvedValue({
      jobId: 'job-3',
      accepted: 1,
      rejected: [
        { deviceId: DEV_1, code: 'UNINSTALL_NOT_CONFIRMED' },
        { deviceId: DEV_2, code: 'SOME_OTHER_CODE' },
      ],
    } as Awaited<ReturnType<typeof startBulkPurge>>);
    vi.mocked(fetchPurgeRun).mockResolvedValue({
      state: 'waiting',
      progress: { done: 0, total: 1 },
      result: null,
      failedReason: null,
    });

    await renderWithRemovedFleet();
    fireEvent.click(screen.getByTestId('bulk-permanent-delete'));
    fireEvent.change(await screen.findByTestId('bulk-purge-count'), { target: { value: '2' } });
    fireEvent.click(screen.getByTestId('confirm-bulk-purge'));

    await waitFor(() =>
      expect(vi.mocked(showToast)).toHaveBeenCalledWith({
        type: 'warning',
        message:
          '1 skipped because its agent never confirmed the uninstall. Delete it on its own from the device page. 1 skipped with reason SOME_OTHER_CODE.',
      }),
    );
    expect(vi.mocked(showToast)).not.toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining('permanently deleted') }),
    );
  });

  it('surfaces a whole-selection rejection and never starts polling', async () => {
    const { startBulkPurge, fetchPurgeRun } = await import('../../services/deviceActions');
    const { showToast } = await import('../shared/Toast');
    vi.mocked(startBulkPurge).mockRejectedValue(
      new Error('No selected device can be permanently deleted'),
    );

    await renderWithRemovedFleet();
    fireEvent.click(screen.getByTestId('bulk-permanent-delete'));
    fireEvent.change(await screen.findByTestId('bulk-purge-count'), { target: { value: '2' } });
    fireEvent.click(screen.getByTestId('confirm-bulk-purge'));

    await waitFor(() =>
      expect(vi.mocked(showToast)).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'error',
          message: 'No selected device can be permanently deleted',
        }),
      ),
    );
    expect(vi.mocked(fetchPurgeRun)).not.toHaveBeenCalled();
  });

  it('reports a failed run with the reason instead of a silent stall', async () => {
    const { startBulkPurge, fetchPurgeRun } = await import('../../services/deviceActions');
    const { showToast } = await import('../shared/Toast');
    vi.mocked(startBulkPurge).mockResolvedValue({ jobId: 'job-2', accepted: 2, rejected: [] });
    vi.mocked(fetchPurgeRun).mockResolvedValue({
      state: 'failed',
      progress: { done: 0, total: 2 },
      result: null,
      failedReason: 'Redis went away',
    });

    await renderWithRemovedFleet();
    fireEvent.click(screen.getByTestId('bulk-permanent-delete'));
    fireEvent.change(await screen.findByTestId('bulk-purge-count'), { target: { value: '2' } });

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      fireEvent.click(screen.getByTestId('confirm-bulk-purge'));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(vi.mocked(startBulkPurge)).toHaveBeenCalled();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
      });
    } finally {
      vi.useRealTimers();
    }

    await waitFor(() =>
      expect(vi.mocked(showToast)).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'error', message: expect.stringContaining('Redis went away') }),
      ),
    );
  });

  it('names the skipped devices when a run completes with refusals', async () => {
    const { startBulkPurge, fetchPurgeRun } = await import('../../services/deviceActions');
    const { showToast } = await import('../shared/Toast');
    vi.mocked(startBulkPurge).mockResolvedValue({ jobId: 'job-3', accepted: 2, rejected: [] });
    vi.mocked(fetchPurgeRun).mockResolvedValue({
      state: 'completed',
      progress: { done: 2, total: 2 },
      result: {
        purged: [DEV_1],
        skipped: [{ deviceId: DEV_2, code: 'UNINSTALL_PENDING' }],
      },
      failedReason: null,
    });

    await renderWithRemovedFleet();
    fireEvent.click(screen.getByTestId('bulk-permanent-delete'));
    fireEvent.change(await screen.findByTestId('bulk-purge-count'), { target: { value: '2' } });

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      fireEvent.click(screen.getByTestId('confirm-bulk-purge'));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(vi.mocked(startBulkPurge)).toHaveBeenCalled();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
      });
    } finally {
      vi.useRealTimers();
    }

    // A bare "1 deleted" would hide the refusal entirely — the operator would
    // never learn that a device is waiting on an agent uninstall.
    await waitFor(() =>
      expect(vi.mocked(showToast)).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'warning',
          message: expect.stringContaining('UNINSTALL_PENDING'),
        }),
      ),
    );
  });
});

// ---------------------------------------------------------------------------
// #5023 — a mutation must re-resolve the SERVER-side advanced filter, not just
// the device rows.
//
// Advanced filters ("Status is Removed") are resolved server-side into an id
// set by useAdvancedFilterIds and handed to the list/grid as `serverFilterIds`.
// `fetchDevices()` after a mutation refreshed the ROWS only, so a Restore left
// the now-non-matching device in that stale id set and it stayed on screen,
// with a stale count, until a full page reload. Asserting the row disappears
// alone is not enough — the refreshed rows still carry the restored device, so
// what has to be pinned is that the id set was re-resolved.
// ---------------------------------------------------------------------------
describe('DevicesPage — post-mutation refresh re-resolves the advanced filter (#5023)', () => {
  /**
   * Stand in for a "Status is Removed" advanced filter over a removed fleet:
   * the first resolution matches both devices, every later one matches only
   * the device that is still removed.
   */
  async function removedFilterFleet() {
    // An earlier describe pins decodeFilterFromHash to null with
    // mockReturnValue, and vi.clearAllMocks() does not restore an
    // implementation — re-arm the active filter explicitly rather than
    // depending on suite order.
    const { decodeFilterFromHash } = await import('./filterUrl');
    vi.mocked(decodeFilterFromHash).mockReturnValue(activeFilter);

    vi.mocked(fetchAllDevices).mockResolvedValue({
      data: [
        { ...rawDevice(DEV_1, 'host-alpha'), status: 'decommissioned' },
        { ...rawDevice(DEV_3, 'host-gamma'), status: 'decommissioned' },
      ],
    } as never);

    const state = { previewCalls: 0 };
    vi.mocked(fetchWithAuth).mockImplementation(async (url: string) => {
      if (url.startsWith('/filters/preview')) {
        state.previewCalls += 1;
        const deviceIds = state.previewCalls === 1 ? [DEV_1, DEV_3] : [DEV_3];
        return jsonResponse({
          data: { totalCount: deviceIds.length, deviceIds, evaluatedAt: new Date().toISOString() },
        });
      }
      return jsonResponse({ data: [] });
    });
    return state;
  }

  async function renderAndSettle(state: { previewCalls: number }) {
    render(<DevicesPage />);
    const list = await screen.findByTestId('device-list');
    await waitFor(() =>
      expect(list.getAttribute('data-filter-ids')).toBe([DEV_1, DEV_3].sort().join(',')),
    );
    expect(state.previewCalls).toBe(1);
  }

  const filterIds = () => screen.getByTestId('device-list').getAttribute('data-filter-ids');

  it('single Restore drops the restored device from the resolved id set', async () => {
    const state = await removedFilterFleet();
    await renderAndSettle(state);

    fireEvent.click(screen.getByTestId(`row-restore-${DEV_1}`));

    await waitFor(() => expect(restoreCalls()).toEqual([DEV_1]));
    await waitFor(() => expect(state.previewCalls).toBe(2));
    await waitFor(() => expect(filterIds()).toBe(DEV_3));
  });

  it('bulk Restore re-resolves the id set too', async () => {
    const { bulkRestoreDevices } = await import('../../services/deviceActions');
    vi.mocked(bulkRestoreDevices).mockResolvedValue({
      succeeded: [{ deviceId: DEV_1, uninstallAlreadyDispatched: false }],
      failed: [],
    });

    const state = await removedFilterFleet();
    await renderAndSettle(state);

    fireEvent.click(screen.getByTestId('bulk-restore'));

    await waitFor(() => expect(vi.mocked(bulkRestoreDevices)).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(state.previewCalls).toBe(2));
    await waitFor(() => expect(filterIds()).toBe(DEV_3));
  });
});

// ---------------------------------------------------------------------------
// #5023 — single "Delete permanently" is gated like every other destructive
// action.
//
// Bulk purge has always demanded a typed device count (BulkPurgeDialog), but
// the row/card kebab's single Delete permanently went straight to the 5s undo
// toast. Same irreversible operation, one accidental click away in a dense
// list — and unlike Remove there is nothing to restore afterwards.
// ---------------------------------------------------------------------------
describe('DevicesPage — single permanent delete asks first (#5023)', () => {
  beforeEach(() => {
    vi.mocked(fetchAllDevices).mockResolvedValue({
      data: [{ ...rawDevice(DEV_1, 'host-alpha'), status: 'decommissioned' }],
    } as never);
  });

  it('opens a purge-framed confirm dialog instead of deleting immediately', async () => {
    const { showToast } = await import('../shared/Toast');

    render(<DevicesPage />);
    fireEvent.click(await screen.findByTestId(`row-permanent-delete-${DEV_1}`));

    expect(await screen.findByText('Delete host-alpha permanently?')).toBeTruthy();
    // The copy has to say what is actually destroyed — "are you sure?" would
    // read as the (reversible) Remove the operator already knows.
    expect(
      screen.getByText(/deletes all history for this device/i),
    ).toBeTruthy();

    const confirmBtn = screen.getByTestId('confirm-device-action');
    expect(confirmBtn.textContent).toBe('Delete permanently');
    // Irreversible: the stop-octagon variant, not the caution triangle.
    expect(confirmBtn.className).toContain('bg-destructive');

    // Nothing has been queued — not even the undo toast, which is the point:
    // the gate must precede the timer, not race it.
    expect(deleteCalls()).toHaveLength(0);
    expect(vi.mocked(showToast).mock.calls.some(([toast]) => toast.type === 'undo')).toBe(false);
  });

  it('cancelling deletes nothing', async () => {
    render(<DevicesPage />);
    fireEvent.click(await screen.findByTestId(`row-permanent-delete-${DEV_1}`));
    await screen.findByTestId('confirm-device-action');

    fireEvent.click(screen.getByRole('button', { name: /cancel/i }));

    await waitFor(() => expect(screen.queryByTestId('confirm-device-action')).toBeNull());
    expect(deleteCalls()).toHaveLength(0);
  });

  it('confirming still deletes, undo window and all', async () => {
    mockPermanentDelete(jsonResponse({ success: true }));

    render(<DevicesPage />);
    fireEvent.click(await screen.findByTestId(`row-permanent-delete-${DEV_1}`));
    const confirmBtn = await screen.findByTestId('confirm-device-action');

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      fireEvent.click(confirmBtn);
      // The confirm replaces the click as the trigger; the undo window it
      // starts is kept, so a mis-confirm is still recoverable for 5s.
      expect(deleteCalls()).toHaveLength(0);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
      });
    } finally {
      vi.useRealTimers();
    }

    expect(deleteCalls()).toHaveLength(1);
    expect(String(deleteCalls()[0][0])).toBe(`/devices/${DEV_1}/permanent`);
    // First request never forces (#11153): bodyless.
    expect((deleteCalls()[0][1] as RequestInit).body).toBeUndefined();
  });
});

// #11153: the API refuses a permanent delete whose agent never confirmed its
// uninstall (409 UNINSTALL_NOT_CONFIRMED); the explicit dialog choice re-sends
// with { force: true }.
describe('DevicesPage — permanent delete of an unconfirmed uninstall (#11153)', () => {
  beforeEach(() => {
    vi.mocked(fetchAllDevices).mockResolvedValue({
      data: [{ ...rawDevice(DEV_1, 'host-alpha'), status: 'decommissioned' }],
    } as never);
  });

  const notConfirmed = (uninstallState: string) =>
    jsonResponse({ error: 'Agent uninstall was not confirmed', code: 'UNINSTALL_NOT_CONFIRMED', uninstallState }, 409);

  async function confirmFirstDialog() {
    render(<DevicesPage />);
    fireEvent.click(await screen.findByTestId(`row-permanent-delete-${DEV_1}`));
    const confirmBtn = await screen.findByTestId('confirm-device-action');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      fireEvent.click(confirmBtn);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
      });
    } finally {
      vi.useRealTimers();
    }
  }

  it('shows the force dialog with the state copy and no error toast, and does not force the first request', async () => {
    const { showToast } = await import('../shared/Toast');
    mockPermanentDelete(notConfirmed('expired'));

    await confirmFirstDialog();

    expect(await screen.findByTestId('permanent-delete-force-confirm')).toBeTruthy();
    expect(screen.getByText('The agent did not confirm removal')).toBeTruthy();
    expect(screen.getByText(/never came back to collect the uninstall/i)).toBeTruthy();
    expect(screen.getByText(/installed and running/i)).toBeTruthy();
    expect(deleteCalls()).toHaveLength(1);
    expect((deleteCalls()[0][1] as RequestInit).body).toBeUndefined();
    expect(vi.mocked(showToast).mock.calls.some(([t]) => t.type === 'error')).toBe(false);
  });

  it('Delete anyway re-sends the DELETE with { force: true } and toasts success', async () => {
    const { showToast } = await import('../shared/Toast');
    mockPermanentDelete(notConfirmed('failed'), jsonResponse({ success: true }));

    await confirmFirstDialog();
    expect(await screen.findByText(/reported a failure/i)).toBeTruthy();
    fireEvent.click(await screen.findByTestId('permanent-delete-force-confirm'));

    await waitFor(() => expect(deleteCalls()).toHaveLength(2));
    expect((deleteCalls()[1][1] as RequestInit).body).toBe(JSON.stringify({ force: true }));
    await waitFor(() =>
      expect(vi.mocked(showToast)).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'success', message: expect.stringContaining('host-alpha') }),
      ),
    );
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
    const { showToast } = await import('../shared/Toast');
    mockPermanentDelete(jsonResponse({ error: 'Uninstall still pending', code: 'UNINSTALL_PENDING' }, 409));

    await confirmFirstDialog();

    await waitFor(() =>
      expect(vi.mocked(showToast)).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'error', message: expect.stringContaining('Uninstall still pending') }),
      ),
    );
    expect(screen.queryByTestId('permanent-delete-force-confirm')).toBeNull();
    expect(deleteCalls()).toHaveLength(1);
  });

  it('labels UNINSTALL_NOT_CONFIRMED skips in a completed bulk purge', async () => {
    const { startBulkPurge, fetchPurgeRun } = await import('../../services/deviceActions');
    const { showToast } = await import('../shared/Toast');
    const { decodeFilterFromHash } = await import('./filterUrl');
    vi.mocked(decodeFilterFromHash).mockReturnValue(null);
    vi.mocked(startBulkPurge).mockResolvedValue({ jobId: 'job-9', accepted: 2, rejected: [] });
    vi.mocked(fetchPurgeRun).mockResolvedValue({
      state: 'completed',
      progress: { done: 2, total: 2 },
      result: { purged: [], skipped: [{ deviceId: DEV_1, code: 'UNINSTALL_NOT_CONFIRMED' }, { deviceId: DEV_2, code: 'UNINSTALL_NOT_CONFIRMED' }] },
      failedReason: null,
    });
    vi.mocked(fetchAllDevices).mockResolvedValue({
      data: [
        { ...rawDevice(DEV_1, 'host-alpha'), status: 'decommissioned' },
        { ...rawDevice(DEV_2, 'host-beta'), status: 'decommissioned' },
      ],
    } as never);

    render(<DevicesPage />);
    const list = await screen.findByTestId('device-list');
    await waitFor(() => expect(list.getAttribute('data-device-count')).toBe('2'));
    fireEvent.click(screen.getByTestId('bulk-permanent-delete'));
    fireEvent.change(await screen.findByTestId('bulk-purge-count'), { target: { value: '2' } });

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      fireEvent.click(screen.getByTestId('confirm-bulk-purge'));
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    } finally {
      vi.useRealTimers();
    }

    await waitFor(() => {
      const msgs = vi.mocked(showToast).mock.calls.map(c => String(c[0].message));
      expect(msgs.some(m => /2/.test(m) && /never confirmed/i.test(m) && !m.includes('UNINSTALL_NOT_CONFIRMED'))).toBe(true);
    });
  });
});

// 2026-09-06 critique P0: the server filter engine cannot see network rows,
// so the page evaluates them client-side and the segment badges must count
// the SAME rows the list renders — never an unfiltered total.
describe('DevicesPage — class segment badges tell the truth under a filter', () => {
  const NET_ON = '77777777-7777-7777-7777-777777777777';
  const NET_OFF = '88888888-8888-8888-8888-888888888888';

  function rawNetworkDevice(id: string, hostname: string, status: string) {
    return {
      id,
      deviceClass: 'network',
      assetType: 'switch',
      hostname,
      status,
      lastSeenAt: new Date().toISOString(),
      orgId: 'org-1',
      siteId: 'site-1',
      tags: [],
    };
  }

  beforeEach(() => {
    openOnAllClasses();
    vi.mocked(fetchAllNetworkDevices).mockResolvedValue({
      data: [rawNetworkDevice(NET_ON, 'core-sw', 'online'), rawNetworkDevice(NET_OFF, 'old-cam', 'offline')],
      total: 2,
      pagesWalked: 1,
    } as never);
  });

  it('counts only the rows the Online filter leaves: 2 agents from the server id set, 1 network from the client evaluator', async () => {
    const { decodeFilterFromHash } = await import('./filterUrl');
    vi.mocked(decodeFilterFromHash).mockReturnValue(activeFilter); // status = online
    render(<DevicesPage />);
    await screen.findByTestId('device-list');
    await waitFor(() => expect(screen.getByTestId('device-class-segment-all')).toHaveTextContent('3'));
    expect(screen.getByTestId('device-class-segment-agent')).toHaveTextContent('2');
    expect(screen.getByTestId('device-class-segment-network')).toHaveTextContent('1');
    expect(screen.queryByTestId('hidden-network-notice')).toBeNull();
  });

  it('says how many network rows an agent-only filter hides, and which field caused it', async () => {
    const { decodeFilterFromHash } = await import('./filterUrl');
    vi.mocked(decodeFilterFromHash).mockReturnValue({
      operator: 'AND',
      conditions: [{ field: 'patches.pending', operator: 'equals', value: 'yes' }],
    });
    render(<DevicesPage />);
    await screen.findByTestId('device-list');
    const notice = await screen.findByTestId('hidden-network-notice');
    expect(notice.textContent).toMatch(/2 network devices hidden/);
    expect(notice.textContent).toMatch(/Needs Patches/);
    await waitFor(() => expect(screen.getByTestId('device-class-segment-network')).toHaveTextContent('0'));
  });
});


describe('DevicesPage unresolved filter dispatch boundary (RMM-QA-153)', () => {
  it('refuses bulk dispatch from a stale child selection while loading and after 503', async () => {
    const { sendBulkCommand } = await import('../../services/deviceActions');
    let finish!: (response: Response) => void;
    vi.mocked(fetchWithAuth).mockImplementation(url => url.startsWith('/filters/preview')
      ? new Promise(resolve => { finish = resolve; }) : Promise.resolve(jsonResponse({ data: [] })));
    render(<DevicesPage />);
    await screen.findByTestId('device-list');
    expect(screen.getByTestId('device-list')).toHaveAttribute('data-device-count', '3');
    fireEvent.click(screen.getByTestId('bulk-reboot'));
    expect(sendBulkCommand).not.toHaveBeenCalled();
    await act(async () => finish({ ok: false, status: 503 } as Response));
    expect(screen.getByTestId('device-list')).toHaveAttribute('data-filter-ids', '');
    fireEvent.click(screen.getByTestId('bulk-reboot'));
    expect(sendBulkCommand).not.toHaveBeenCalled();
  });
});

// #5213 W02 — the header "Add" split menu. AddDeviceModal/AddNetworkAssetModal
// are stubbed to `() => null` above, so this only exercises the menu's own
// open/close/hash wiring, not the modals' internal behavior (covered by
// AddDeviceModal.test.tsx / AddNetworkAssetModal.test.tsx respectively).
describe('DevicesPage — header "Add" split menu (#5213)', () => {
  beforeEach(() => {
    window.location.hash = '';
  });

  it('opens the menu and selecting "Add network asset…" sets the hash and closes the menu', async () => {
    render(<DevicesPage />);
    await screen.findByTestId('device-list');

    expect(screen.queryByTestId('devices-page-add-menu')).toBeNull();
    fireEvent.click(screen.getByTestId('devices-page-add-menu-trigger'));
    expect(screen.getByTestId('devices-page-add-menu')).toBeTruthy();

    fireEvent.click(screen.getByTestId('devices-page-add-menu-network-asset'));

    expect(window.location.hash).toBe('#add-network-asset');
    // The menu itself closes on selection — it is not the same UI as the modal.
    expect(screen.queryByTestId('devices-page-add-menu')).toBeNull();
  });

  it('does not offer "Install agent…" to a role that cannot mint enrollment keys (#7217)', async () => {
    permState.grants = new Set(['devices:write']);
    try {
      render(<DevicesPage />);
      await screen.findByTestId('device-list');

      fireEvent.click(screen.getByTestId('devices-page-add-menu-trigger'));
      expect(screen.getByTestId('devices-page-add-menu')).toBeTruthy();
      expect(screen.queryByTestId('devices-page-add-menu-install-agent')).toBeNull();
      // The asset entries do not need enrollment keys and stay available.
      expect(screen.getByTestId('devices-page-add-menu-add-manual-asset')).toBeTruthy();
    } finally {
      permState.grants = new Set(['organizations:write', 'devices:write']);
    }
  });

  it('selecting "Install agent…" closes the menu without touching the hash', async () => {
    render(<DevicesPage />);
    await screen.findByTestId('device-list');

    fireEvent.click(screen.getByTestId('devices-page-add-menu-trigger'));
    fireEvent.click(screen.getByTestId('devices-page-add-menu-install-agent'));

    expect(window.location.hash).toBe('');
    expect(screen.queryByTestId('devices-page-add-menu')).toBeNull();
  });
});

describe('DevicesPage — header refresh button', () => {
  it('refetches the fleet in place without dropping the list into the loading skeleton', async () => {
    render(<DevicesPage />);
    await screen.findByTestId('device-list');
    expect(vi.mocked(fetchAllDevices)).toHaveBeenCalledTimes(1);

    let resolveSecond: (v: unknown) => void = () => {};
    vi.mocked(fetchAllDevices).mockImplementationOnce(
      () => new Promise((resolve) => { resolveSecond = resolve; }) as never
    );

    fireEvent.click(screen.getByTestId('devices-page-refresh'));

    // While the refetch is in flight the list stays mounted (no skeleton swap).
    expect(vi.mocked(fetchAllDevices)).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('device-list')).toBeTruthy();
    expect(screen.getByTestId('devices-page-refresh').getAttribute('aria-busy')).toBe('true');

    await act(async () => {
      resolveSecond({ data: [rawDevice(DEV_1, 'host-refreshed')] });
    });

    await waitFor(() => {
      expect(screen.getByTestId('device-list').getAttribute('data-hostnames')).toContain('host-refreshed');
    });
    expect(screen.getByTestId('devices-page-refresh').getAttribute('aria-busy')).toBe('false');
  });

  it('keeps the last-good list on screen and toasts when a background refresh fails', async () => {
    const { showToast } = await import('../shared/Toast');
    render(<DevicesPage />);
    await screen.findByTestId('device-list');

    vi.mocked(fetchAllDevices).mockRejectedValueOnce(new Error('boom'));
    fireEvent.click(screen.getByTestId('devices-page-refresh'));

    await waitFor(() => {
      expect(vi.mocked(showToast)).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    });
    // No full-page error card: the rows the user was looking at are still there.
    expect(screen.getByTestId('device-list').getAttribute('data-hostnames')).toContain('host-alpha');
    expect(screen.queryByText('Try again')).toBeNull();
    const btn = screen.getByTestId('devices-page-refresh');
    expect(btn.getAttribute('aria-busy')).toBe('false');
    expect((btn as HTMLButtonElement).disabled).toBe(false);
  });
});

describe('DevicesPage — hardware health (#6854 W04)', () => {
  it('maps the rollup and summary, with no standalone hardware dropdown', async () => {
    const { decodeFilterFromHash } = await import('./filterUrl');
    vi.mocked(decodeFilterFromHash).mockReturnValueOnce(null);
    window.history.replaceState(null, '', window.location.pathname);
    vi.mocked(fetchAllDevices).mockResolvedValue({
      data: [{ ...rawDevice(DEV_1, 'raid-host'), hardwareHealth: 'unknown', hardwareHealthSummary: { counts: { unknown: 2 }, controllerNames: [] } }],
      total: 1, pagesWalked: 1,
    } as never);
    render(<DevicesPage />);
    await waitFor(() => expect(screen.getByTestId('device-list')).toHaveAttribute('data-device-count', '1'));
    expect(screen.getByTestId('device-list')).toHaveAttribute('data-hardware-health', 'unknown');
    expect(screen.getByTestId('device-list')).toHaveAttribute('data-hardware-summary', '[{"unknown":2}]');
    // Hardware health is a field in the shared filter builder (`hardware.health`),
    // not a second, page-local filter control.
    expect(screen.queryByTestId('hardware-health-filter')).toBeNull();
    expect(fetchAllDevices).not.toHaveBeenCalledWith(expect.objectContaining({ hardwareHealth: expect.anything() }));
  });
});

// deviceFetchGeneration guard: the header Refresh carries no abort signal, so
// it can still be in flight when an org switch starts a newer fetch. The late
// refresh must not overwrite the newer org's list.
describe('DevicesPage — stale fetch guard', () => {
  it('ignores a manual refresh that lands after an org switch', async () => {
    const { decodeFilterFromHash } = await import('./filterUrl');
    vi.mocked(decodeFilterFromHash).mockReturnValue(null);
    window.history.replaceState(null, '', window.location.pathname);
    const all = { data: [rawDevice(DEV_1, 'old-host'), rawDevice(DEV_2, 'other-host')], total: 2, pagesWalked: 1 };
    let finishOld!: (value: typeof all) => void;
    vi.mocked(fetchAllDevices).mockResolvedValueOnce(all as never)
      .mockReturnValueOnce(new Promise(resolve => { finishOld = resolve; }) as never)
      .mockResolvedValue({ data: [rawDevice(DEV_1, 'org-host')], total: 1, pagesWalked: 1 } as never);
    const saved = { ...orgStoreState };
    try {
      const { rerender } = render(<DevicesPage />);
      await waitFor(() => expect(screen.getByTestId('device-list')).toHaveAttribute('data-device-count', '2'));
      fireEvent.click(screen.getByTestId('devices-page-refresh'));
      await waitFor(() => expect(fetchAllDevices).toHaveBeenCalledTimes(2));
      Object.assign(orgStoreState, { allOrgs: false, currentOrgId: 'org-1', lastOrgId: 'org-1', organizations: [{ id: 'org-1', name: 'Org One' }] });
      rerender(<DevicesPage />);
      await waitFor(() => expect(screen.getByTestId('device-list')).toHaveAttribute('data-hostnames', 'org-host'));
      await act(async () => { finishOld(all); });
      expect(screen.getByTestId('device-list')).toHaveAttribute('data-hostnames', 'org-host');
      expect(screen.getByTestId('device-list')).toHaveAttribute('data-device-count', '1');
    } finally {
      Object.assign(orgStoreState, saved);
    }
  });
});

// #9035: ~490px of chrome before the first row. The scope folds into the
// heading, the class segment only renders when it has something to say, and
// the view toggle moves into the table header strip.
describe('DevicesPage — page chrome (#9035)', () => {
  const NET_9 = '99999999-9999-9999-9999-999999999999';
  const savedOrgState = { ...orgStoreState };

  afterEach(async () => {
    Object.assign(orgStoreState, savedOrgState);
    history.replaceState(null, '', '/');
    // mockReturnValue persists across tests; hand later suites the harness default.
    const { decodeFilterFromHash } = await import('./filterUrl');
    vi.mocked(decodeFilterFromHash).mockReturnValue(activeFilter);
  });

  async function renderAgentOnly() {
    const { decodeFilterFromHash } = await import('./filterUrl');
    vi.mocked(decodeFilterFromHash).mockReturnValue(null);
    render(<DevicesPage />);
    const list = await screen.findByTestId('device-list');
    await waitFor(() => expect(list.getAttribute('data-device-count')).toBe('3'));
    return list;
  }

  it('names the fleet scope inside the heading', async () => {
    await renderAgentOnly();
    const heading = screen.getByTestId('devices-heading');
    expect(heading).toHaveTextContent('Devices & Assets');
    expect(screen.getByTestId('devices-heading-scope')).toHaveTextContent('All organizations');
    expect(heading).toContainElement(screen.getByTestId('devices-heading-scope'));
  });

  it('names the working org inside the heading', async () => {
    orgStoreState.currentOrgId = 'org-1';
    orgStoreState.allOrgs = false;
    orgStoreState.organizations = [{ id: 'org-1', name: 'Acme Dental' }];
    await renderAgentOnly();
    expect(screen.getByTestId('devices-heading-scope')).toHaveTextContent('Acme Dental');
  });

  it('hides the class segment for an agent-only fleet even with the network arm on', async () => {
    flagState.ENABLE_NETWORK_DEVICES_IN_LIST = true;
    history.replaceState(null, '', '/devices');
    await renderAgentOnly();
    expect(screen.queryByTestId('device-class-segment')).toBeNull();
  });

  it('shows the class segment once a network device exists', async () => {
    history.replaceState(null, '', '/devices');
    const { decodeFilterFromHash } = await import('./filterUrl');
    vi.mocked(decodeFilterFromHash).mockReturnValue(null);
    vi.mocked(fetchAllNetworkDevices).mockResolvedValue({
      data: [{ id: NET_9, deviceClass: 'network', assetType: 'printer', hostname: 'Lobby Printer', status: 'online', lastSeenAt: new Date().toISOString(), orgId: 'org-1', siteId: 'site-1' }],
      total: 1,
      pagesWalked: 1,
    } as never);
    render(<DevicesPage />);
    expect(await screen.findByTestId('device-class-segment')).toBeInTheDocument();
  });

  it('keeps the class segment when a deep link selects a non-agent class, so it can be undone', async () => {
    history.replaceState(null, '', '/devices#deviceClass=network');
    const { decodeFilterFromHash } = await import('./filterUrl');
    vi.mocked(decodeFilterFromHash).mockReturnValue(null);
    render(<DevicesPage />);
    await screen.findByTestId('device-list');
    expect(await screen.findByTestId('device-class-segment')).toBeInTheDocument();
  });

  it('lets the list mirror its sort into the URL hash (#9037)', async () => {
    const list = await renderAgentOnly();
    expect(list.getAttribute('data-sort-in-hash')).toBe('true');
  });

  it('moves the list/grid toggle into the table header strip', async () => {
    await renderAgentOnly();
    const actions = screen.getByTestId('device-list-header-actions');
    expect(actions).toContainElement(screen.getByLabelText('Grid view'));
  });

  it('gives grid view its own strip with the count and the toggle', async () => {
    await renderAgentOnly();
    fireEvent.click(screen.getByLabelText('Grid view'));
    const strip = await screen.findByTestId('device-grid-header-strip');
    expect(strip).toHaveTextContent('3 of 3 devices');
    expect(strip).toContainElement(screen.getByLabelText('List view'));
  });
});

// #9036: the empty state is chosen by cause, and an empty org renders no dead
// controls (chip strip, class segment, count line, pager).
describe('DevicesPage — empty states (#9036)', () => {
  const savedOrgState = { ...orgStoreState };

  afterEach(async () => {
    Object.assign(orgStoreState, savedOrgState);
    history.replaceState(null, '', '/');
    // mockReturnValue persists across tests; hand later suites the harness default.
    const { decodeFilterFromHash } = await import('./filterUrl');
    vi.mocked(decodeFilterFromHash).mockReturnValue(activeFilter);
  });

  async function renderEmpty() {
    const { decodeFilterFromHash } = await import('./filterUrl');
    vi.mocked(decodeFilterFromHash).mockReturnValue(null);
    vi.mocked(fetchAllDevices).mockResolvedValue({ data: [] } as never);
    render(<DevicesPage />);
  }

  function selectOrg(name: string) {
    orgStoreState.currentOrgId = 'org-1';
    orgStoreState.allOrgs = false;
    orgStoreState.organizations = [{ id: 'org-1', name }];
  }

  it('(a) names the org, offers Install agent and View all organizations', async () => {
    selectOrg('Acme Dental');
    await renderEmpty();
    const empty = await screen.findByTestId('devices-empty-org');
    expect(empty).toHaveTextContent('No devices in Acme Dental yet');
    expect(empty).not.toHaveTextContent('Your fleet is empty');
    expect(screen.getByTestId('devices-empty-install-agent')).toBeInTheDocument();
    expect(screen.getByTestId('devices-empty-view-all-orgs')).toBeInTheDocument();
  });

  it('(a) "View all organizations" switches to the fleet view', async () => {
    selectOrg('Acme Dental');
    await renderEmpty();
    fireEvent.click(await screen.findByTestId('devices-empty-view-all-orgs'));
    expect(applyOrgSwitch).toHaveBeenCalledWith(null, 'Showing all organizations');
  });

  it('(a) "Install agent" opens the install flow', async () => {
    selectOrg('Acme Dental');
    await renderEmpty();
    expect(screen.queryByTestId('add-device-modal-stub')).toBeNull();
    fireEvent.click(await screen.findByTestId('devices-empty-install-agent'));
    expect(screen.getByTestId('add-device-modal-stub')).toBeInTheDocument();
  });

  it('(a) hides Install agent for a role that cannot mint enrollment keys', async () => {
    permState.grants = new Set(['devices:write']);
    try {
      selectOrg('Acme Dental');
      await renderEmpty();
      await screen.findByTestId('devices-empty-org');
      expect(screen.queryByTestId('devices-empty-install-agent')).toBeNull();
    } finally {
      permState.grants = new Set(['organizations:write', 'devices:write']);
    }
  });

  it('(a) renders no chip strip, class segment, count line or pager', async () => {
    selectOrg('Acme Dental');
    history.replaceState(null, '', '/devices#deviceClass=network');
    await renderEmpty();
    await screen.findByTestId('devices-empty-org');
    expect(screen.queryByTestId('device-filter-toolbar-stub')).toBeNull();
    expect(screen.queryByTestId('device-class-segment')).toBeNull();
    expect(screen.queryByTestId('device-list')).toBeNull();
    expect(screen.queryByTestId('device-grid-header-strip')).toBeNull();
  });

  it('(b) keeps "Your fleet is empty" with the install guide in fleet view', async () => {
    await renderEmpty();
    const empty = await screen.findByTestId('devices-empty-fleet');
    expect(empty).toHaveTextContent('Your fleet is empty');
    expect(screen.queryByTestId('devices-empty-org')).toBeNull();
    expect(screen.queryByTestId('device-filter-toolbar-stub')).toBeNull();
  });

  it('(c) offers no Clear filters when nothing clearable is active (review)', async () => {
    const { decodeFilterFromHash } = await import('./filterUrl');
    vi.mocked(decodeFilterFromHash).mockReturnValue(null);
    render(<DevicesPage />);
    await screen.findByTestId('device-list');
    expect(screen.queryByTestId('stub-clear-filters')).toBeNull();
  });

  it('(c) keeps the toolbar and hands the list a Clear filters action when filters match nothing', async () => {
    // The harness filter (status=online) resolves to DEV_1 + DEV_3.
    const { decodeFilterFromHash } = await import('./filterUrl');
    vi.mocked(decodeFilterFromHash).mockReturnValue(activeFilter);
    render(<DevicesPage />);
    const list = await screen.findByTestId('device-list');
    expect(screen.getByTestId('device-filter-toolbar-stub')).toBeInTheDocument();
    expect(screen.queryByTestId('devices-empty-org')).toBeNull();
    await waitFor(() => expect(list.getAttribute('data-filter-ids')).not.toBe(''));
    fireEvent.click(screen.getByTestId('stub-clear-filters'));
    await waitFor(() => expect(screen.getByTestId('device-list').getAttribute('data-filter-ids')).toBe(''));
  });
});


describe('DevicesPage wake refusals', () => {
  beforeEach(async () => {
    history.replaceState(null, '', '/devices');
    const { decodeFilterFromHash } = await import('./filterUrl');
    vi.mocked(decodeFilterFromHash).mockReturnValue(null);
    const actual = await vi.importActual<typeof import('../../services/deviceActions')>('../../services/deviceActions');
    const mocked = await import('../../services/deviceActions');
    vi.mocked(mocked.requestBulkWakeCommand).mockImplementation(actual.requestBulkWakeCommand);
  });
  it('single wake on TARGET_ONLINE names the device and shows the server message', async () => {
    const { showToast } = await import('../shared/Toast');
    render(<DevicesPage />);
    await screen.findByTestId('device-list');
    vi.mocked(fetchWithAuth).mockResolvedValue(jsonResponse({ code: 'TARGET_ONLINE', error: 'Target device is already online.' }, 412));
    fireEvent.click(screen.getByTestId(`row-wake-${DEV_1}`));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'error', message: 'host-alpha: Target device is already online.' }));
    expect(showToast).toHaveBeenCalledTimes(1);
  });

  it.each([
    [412, { code: 'TARGET_ONLINE', error: 'Target device is already online.' }],
    [200, { success: false, code: 'TARGET_ONLINE', error: 'Target device is already online.' }],
  ])('bulk refusal at HTTP %s toasts once', async (status, body) => {
    const { showToast } = await import('../shared/Toast');
    render(<DevicesPage />);
    await screen.findByTestId('device-list');
    vi.mocked(fetchWithAuth).mockResolvedValue(jsonResponse(body, status));
    fireEvent.click(screen.getByTestId('bulk-wake'));
    fireEvent.click(await screen.findByTestId('confirm-bulk-command'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'error', message: 'Target device is already online.' }));
    expect(showToast).toHaveBeenCalledTimes(1);
  });

  it.each([
    [{ succeeded: [{ deviceId: DEV_1 }], failed: [] }, 'success', 'Sent to 1, skipped 0'],
    [{ succeeded: [], failed: [{ deviceId: DEV_1, code: 'TARGET_ONLINE' }] }, 'success', 'Sent to 0, skipped 1: 1 already online'],
    [{ succeeded: [{ deviceId: DEV_1 }], failed: [{ deviceId: DEV_2, code: 'NO_RELAY' }] }, 'warning', 'Sent to 1, skipped 1: 1 with no online peer at their site'],
    [{ succeeded: [], failed: [{ deviceId: DEV_1, code: 'NEW_CODE', message: 'Blocked by wake policy' }] }, 'error', 'Sent to 0, skipped 1: 1 Blocked by wake policy'],
  ])('reports bulk outcomes without an extra toast', async (body, type, message) => {
    const { showToast } = await import('../shared/Toast');
    render(<DevicesPage />);
    await screen.findByTestId('device-list');
    vi.mocked(fetchWithAuth).mockResolvedValue(jsonResponse(body));
    fireEvent.click(screen.getByTestId('bulk-wake'));
    fireEvent.click(await screen.findByTestId('confirm-bulk-command'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type, message }));
    expect(showToast).toHaveBeenCalledTimes(1);
  });

  it('single wake success toasts and starts the outcome watcher', async () => {
    const { showToast } = await import('../shared/Toast');
    const { watchWakeOutcome } = await import('../../services/deviceActions');
    vi.mocked(watchWakeOutcome).mockResolvedValue('aborted');
    render(<DevicesPage />);
    await screen.findByTestId('device-list');
    vi.mocked(fetchWithAuth).mockResolvedValue(jsonResponse({
      commandId: 'command-1', wakeAttemptId: 'attempt-1', type: 'wake_on_lan',
      relay: { hostname: 'relay-example' }, broadcast: '192.0.2.255',
    }, 202));
    fireEvent.click(screen.getByTestId(`row-wake-${DEV_1}`));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({
      type: 'success',
      message: expect.stringMatching(/Wake-on-LAN sent to .* via relay-example \(192\.0\.2\.255\)/),
    }));
    expect(watchWakeOutcome).toHaveBeenCalledWith(DEV_1, { signal: expect.any(AbortSignal) });
    expect(showToast).toHaveBeenCalledTimes(1);
  });

  it('uses the auth redirect without an error toast on a single wake 401', async () => {
    const { showToast } = await import('../shared/Toast');
    const { handleSessionExpired } = await import('../../stores/auth');
    render(<DevicesPage />);
    await screen.findByTestId('device-list');
    vi.mocked(fetchWithAuth).mockResolvedValue(jsonResponse({ error: 'Unauthorized' }, 401));
    fireEvent.click(screen.getByTestId(`row-wake-${DEV_1}`));
    await waitFor(() => expect(handleSessionExpired).toHaveBeenCalledTimes(1));
    expect(showToast).not.toHaveBeenCalled();
  });

  it('bulk wake reports "Sent to N, skipped M" with skips grouped by code', async () => {
    const { showToast } = await import('../shared/Toast');
    render(<DevicesPage />);
    await screen.findByTestId('device-list');
    vi.mocked(fetchWithAuth).mockResolvedValue(jsonResponse({
      succeeded: [{ deviceId: DEV_1 }],
      failed: [
        { deviceId: DEV_2, code: 'TARGET_ONLINE', message: 'Already online' },
        { deviceId: DEV_3, code: 'TARGET_ONLINE', message: 'Already online' },
      ],
    }));
    fireEvent.click(screen.getByTestId('bulk-wake'));
    fireEvent.click(await screen.findByTestId('confirm-bulk-command'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'success', message: 'Sent to 1, skipped 2: 2 already online' }));
    expect(showToast).toHaveBeenCalledTimes(1);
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
