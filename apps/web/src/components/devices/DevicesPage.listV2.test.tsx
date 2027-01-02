import '@/lib/i18n';

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEVICE_STANDARD_BULK_ACTION_IDS, type DeviceSummary } from '@breeze/shared';

import { navigateTo } from '@/lib/navigation';
import DevicesPage, { HostedDeviceList, PinnedDeviceList } from './DevicesPage';
import { fetchWithAuth } from '../../stores/auth';
import { fetchAllDevices, fetchAllNetworkDevices, fetchAllManualAssets } from '../../lib/devicesFetch';
import { useFeaturesStore } from '../../stores/featuresStore';
import type { DeviceListViewProps } from './list/DeviceListView';
import { sendBulkCommand } from '../../services/deviceActions';
import { showToast } from '../shared/Toast';
import {
  LINKED_PROFILE_COLLAPSE_STORAGE_KEY,
  readLinkedProfileCollapsePreference,
  writeLinkedProfileCollapsePreference,
} from '../../lib/appearance';

// The Devices page's list (#13852 W2c, W3a4, W3b): the new list is the only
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
// Mocks — keep DevicesPage's own logic live; stub network, side-effectful
// children, and the filter-URL state.
// ---------------------------------------------------------------------------

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  handleSessionExpired: vi.fn(),
  useAuthStore: (select: (state: { user: null }) => unknown) => select({ user: null }),
}));

// #7217 — "Install agent…" is offered only to a role that can mint enrollment
// keys (organizations:write). Mutable so a case can drop the grant.
const permState = vi.hoisted(() => ({ grants: new Set<string>(['organizations:write', 'devices:write', 'scripts:execute']), known: true }));
const stream = vi.hoisted(() => ({ onEvent: undefined as undefined | ((event: unknown) => void) }));
const addDevice = vi.hoisted(() => ({ liveEvents: undefined as DeviceListViewProps['liveEvents'] }));
vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({
    permissions: permState.known ? [] : undefined,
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
  useEventStream: ({ onEvent }: { onEvent: (event: unknown) => void }) => {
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
  default: ({ isOpen, initialSiteId, liveEvents }: { isOpen: boolean; initialSiteId?: string | null; liveEvents?: DeviceListViewProps['liveEvents'] }) => {
    addDevice.liveEvents = liveEvents;
    return isOpen ? <div data-testid="add-device-modal-stub" data-initial-site={initialSiteId ?? ''} /> : null;
  },
}));
vi.mock('./AddNetworkAssetModal', () => ({
  default: ({ isOpen, onClose }: { isOpen: boolean; onClose: () => void }) =>
    isOpen ? <button type="button" data-testid="network-asset-modal-close" onClick={onClose}>close</button> : null,
}));
vi.mock('./RmmCustomFieldImport', () => ({
  default: () => <div data-testid="rmm-import-stub" />,
}));
vi.mock('./ManualAssetModal', () => ({
  default: ({ isOpen, existing, readOnly }: { isOpen: boolean; existing?: { notes?: string | null } | null; readOnly?: boolean }) =>
    isOpen ? <div data-testid="manual-asset-modal-stub" data-notes={existing?.notes ?? ''} data-read-only={String(readOnly)} /> : null,
}));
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


// The new list is covered by its own suite; this stand-in records what the page hands it.
const listView = vi.hoisted(() => ({
  props: null as null | DeviceListViewProps,
  onRender: undefined as undefined | ((props: DeviceListViewProps) => void),
}));
vi.mock('./list/DeviceListView', () => ({
  DeviceListView: (props: DeviceListViewProps) => {
    listView.props = props;
    listView.onRender?.(props);
    return (
      <div
        data-testid="device-list-v2-stub"
        data-refresh-key={String(props.refreshKey ?? 0)}
        data-context={JSON.stringify(props.context)}
        data-handlers={Object.keys(props.handlers).sort().join(',')}
      >
        <div data-testid="stub-toolbar-end">{props.toolbarEnd}</div>
        <div data-testid="stub-empty-state">{props.emptyState}</div>
      </div>
    );
  },
}));

function jsonResponse(payload: unknown, status = 200) {
  return { ok: status < 400, status, json: async () => payload } as unknown as Response;
}

const DEV_1 = '11111111-1111-4111-8111-111111111111';
const OFF_PAGE = '22222222-2222-4222-8222-222222222222';

function summary(id: string, hostname: string): DeviceSummary {
  return {
    rowId: `agent:${id}`, id, class: 'agent', orgId: 'org-1', orgName: 'Org One', siteId: 'site-1', siteName: 'Main',
    agentId: 'a1', hostname, displayName: null, status: 'online', os: 'windows', osVersion: '11', osBuild: null,
    architecture: null, deviceRole: 'workstation', isHeadless: null, pendingReboot: null, cpuPercent: null,
    ramPercent: null, batteryStatus: null, cpuModel: null, cpuCores: null, ramTotalMb: null, diskTotalGb: null,
    serialNumber: null, productSku: null, hardwareModel: null, lastSeenAt: null, enrolledAt: null,
    agentVersion: null, watchdogVersion: null, helperVersion: null, agentServerUrl: null, wanIp: null, lanIp: null,
    tags: [], lastUser: null, uptimeSeconds: null, desktopAccess: null, activeVpns: null, reliabilityScore: null,
    hardwareHealth: null, linkGroupId: null, linkGroupRole: null,
  };
}

const urlsFetched = () => vi.mocked(fetchWithAuth).mock.calls.map(([url]) => String(url));

function setPreview(state: 'on' | 'off' | 'unsettled') {
  useFeaturesStore.setState({
    loaded: state !== 'unsettled',
    configOk: state !== 'unsettled',
    previewFeatures: state === 'on' ? ['device_list_v2'] : [],
    // Settled so the store does not request /config itself.
    load: async () => {},
  } as never);
}

beforeEach(() => {
  vi.clearAllMocks();
  listView.props = null;
  window.localStorage.clear();
  history.replaceState(null, '', '/devices');
  vi.mocked(fetchAllDevices).mockResolvedValue({ data: [{ id: DEV_1, hostname: 'host-alpha', osType: 'windows', status: 'online', orgId: 'org-1', siteId: 'site-1', tags: [] }] } as never);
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

describe('DevicesPage — the new list is the default (#13852 W3a4)', () => {
  it('mounts the new list with no preview granted and makes none of the old list\'s fleet reads', async () => {
    setPreview('off');
    render(<DevicesPage />);
    expect(await screen.findByTestId('device-list-v2-stub')).toBeInTheDocument();
    await waitFor(() => expect(urlsFetched()).toContain('/orgs'));
    expect(fetchAllDevices).not.toHaveBeenCalled();
    expect(urlsFetched()).not.toContain('/device-groups?includeMemberships=true');
    expect(screen.queryByTestId('device-list')).toBeNull();
  });

  it('reads the group choices with ownerScope=all so partner-wide groups can be named (#14022)', async () => {
    setPreview('off');
    vi.mocked(fetchWithAuth).mockImplementation(async (url: string) =>
      String(url).split('?')[0] === '/device-groups'
        ? jsonResponse({
            data: [
              { id: 'group-org', name: 'Servers', type: 'static', orgId: 'org-1', deviceCount: 1 },
              // A partner-wide group: no org of its own, only the partner's id.
              { id: 'group-partner', name: 'QA partner macOS', type: 'static', orgId: null, deviceCount: 1 },
            ],
          })
        : jsonResponse({ data: [] }));
    render(<DevicesPage />);
    expect(await screen.findByTestId('device-list-v2-stub')).toBeInTheDocument();
    // The chip, the value picker and the Admit dialog all name groups from the
    // lookup the page hands the list; the API's default scope leaves out
    // partner-wide groups, and the chip then shows the group's id instead.
    expect(urlsFetched()).toContain('/device-groups?ownerScope=all');
    await waitFor(() => expect(listView.props!.toolbarOptions?.groups).toHaveLength(2));
    expect(listView.props!.toolbarOptions?.groups?.map((group) => group.id)).toEqual(['group-org', 'group-partner']);
  });

  it('does not wait for the preview answer: the new list mounts before /config answers', async () => {
    setPreview('unsettled');
    render(<DevicesPage />);
    expect(await screen.findByTestId('device-list-v2-stub')).toBeInTheDocument();
    expect(fetchAllDevices).not.toHaveBeenCalled();
  });

  it('opening and closing a dialog keeps the new list\'s keys and the org in the hash', async () => {
    setPreview('off');
    history.replaceState(null, '', '/devices#filters=abc&page=3&size=50&orgId=org-1');
    render(<DevicesPage />);
    await screen.findByTestId('device-list-v2-stub');
    fireEvent.click(screen.getByTestId('devices-page-add-menu-trigger'));
    fireEvent.click(await screen.findByTestId('devices-page-add-menu-network-asset'));
    expect(window.location.hash).toBe('#add-network-asset&filters=abc&page=3&size=50&orgId=org-1');
    fireEvent.click(await screen.findByTestId('network-asset-modal-close'));
    expect(window.location.hash).toBe('#filters=abc&page=3&size=50&orgId=org-1');
    expect(screen.queryByTestId('network-asset-modal-close')).toBeNull();
  });

  it('a dialog link with list keys after it still opens the dialog', async () => {
    setPreview('off');
    history.replaceState(null, '', '/devices#add-network-asset&filters=abc');
    render(<DevicesPage />);
    expect(await screen.findByTestId('network-asset-modal-close')).toBeInTheDocument();
  });

  it('#add-device&site=<id> opens Add device on that site, and a plain #add-device on none (#14516)', async () => {
    setPreview('off');
    const site = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    history.replaceState(null, '', `/devices#add-device&site=${site}`);
    render(<DevicesPage />);
    expect((await screen.findByTestId('add-device-modal-stub')).getAttribute('data-initial-site')).toBe(site);
    cleanup();
    history.replaceState(null, '', '/devices#add-device');
    render(<DevicesPage />);
    expect((await screen.findByTestId('add-device-modal-stub')).getAttribute('data-initial-site')).toBe('');
  });

  it.each([
    ['add-network-asset', 'network-asset-modal-close'],
    ['add-manual-asset', 'manual-asset-modal-stub'],
    ['import-definitions', 'rmm-import-stub'],
    ['import-values', 'rmm-import-stub'],
  ])('the Devices page itself still opens #%s from the hash (#13852)', async (token, testId) => {
    setPreview('off');
    history.replaceState(null, '', `/devices#${token}`);
    render(<DevicesPage />);
    expect(await screen.findByTestId(testId)).toBeInTheDocument();
  });

});

describe('DevicesPage: a side read that does not answer', () => {
  /** Ends only with the signal it is given, as a request on a dead line does. */
  const never = (init?: { signal?: AbortSignal }) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(init.signal!.reason));
  });
  const without = (path: string) => vi.mocked(fetchWithAuth).mockImplementation(((url: string, init?: { signal?: AbortSignal }) => {
    if (url.split('?')[0] === path) return never(init);
    return Promise.resolve(jsonResponse({ data: url === '/orgs' ? [{ id: 'org-1', name: 'Org One' }] : [] }));
  }) as never);

  it('the versions only colour a column: the list does not wait for them', async () => {
    without('/agent-versions/effective');
    render(<DevicesPage />);
    expect(await screen.findByTestId('device-list-v2-stub')).toBeInTheDocument();
  });

  it.each(['/orgs', '/orgs/sites', '/device-groups'])('%s: the page ends its loading and offers the read again', async (path) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      without(path);
      render(<DevicesPage />);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(screen.queryByTestId('device-list-v2-stub')).toBeNull();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await screen.findByTestId('device-list-v2-stub')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('DevicesPage: the choices of the filter bar that cannot be read', () => {
  type Answer = () => Promise<Response>;
  const ok: Record<string, Answer> = {
    '/orgs': async () => jsonResponse({ data: [{ id: 'org-1', name: 'Org One' }] }),
    '/orgs/sites': async () => jsonResponse({ data: [{ id: 'site-1', name: 'Main', orgId: 'org-1' }] }),
    '/device-groups': async () => jsonResponse({ data: [{ id: 'group-1', name: 'Servers', type: 'static', deviceCount: 1 }] }),
  };
  let answers: Record<string, Answer>;
  const reads = () => urlsFetched().map((url) => url.split('?')[0]!).filter((path) => path in ok);

  beforeEach(() => {
    setPreview('off');
    answers = { ...ok };
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(fetchWithAuth).mockImplementation(async (url: string) =>
      (answers[String(url).split('?')[0]!] ?? (async () => jsonResponse({ data: [] })))());
  });

  it.each([
    ['/orgs', 'organizations', 'orgs'],
    ['/orgs/sites', 'sites', 'sites'],
    ['/device-groups', 'device groups', 'groups'],
  ] as const)('a failed read of %s is named, the others stay, and Retry reads only it', async (path, name, option) => {
    for (const fail of [
      () => Promise.reject(new TypeError('Failed to fetch')),
      async () => jsonResponse({}, 500),
    ] satisfies Answer[]) {
      answers = { ...ok, [path]: fail };
      render(<DevicesPage />);
      const notice = await screen.findByText(new RegExp(`These filter choices could not be loaded: ${name}\\.`));
      expect(screen.getByTestId('device-list-v2-stub')).toBeInTheDocument();
      const options = () => listView.props!.toolbarOptions as unknown as Record<string, unknown[]>;
      for (const other of ['orgs', 'sites', 'groups']) expect(options()[other]).toHaveLength(other === option ? 0 : 1);

      let answer!: () => void;
      answers = { ...ok, [path]: () => new Promise((resolve) => { answer = () => { void ok[path]!().then(resolve); }; }) };
      vi.mocked(fetchWithAuth).mockClear();
      const retry = within(notice).getByRole('button', { name: 'Retry' });
      retry.focus();
      fireEvent.click(retry);
      fireEvent.click(retry);
      await waitFor(() => expect(reads()).toEqual([path]));
      await waitFor(() => expect(retry).toHaveFocus());
      await act(async () => { answer(); });
      await waitFor(() => expect(screen.queryByText(/could not be loaded/)).toBeNull());
      expect(options()[option]).toHaveLength(1);
      expect(document.activeElement).not.toBe(document.body);
      cleanup();
    }
  });

  it('a refused read says that access is missing and offers no Retry', async () => {
    answers = { ...ok, '/device-groups': async () => jsonResponse({ error: 'Forbidden' }, 403) };
    render(<DevicesPage />);
    expect(await screen.findByText("You don't have permission to view these filter choices: device groups.")).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });
});

describe('DevicesPage — device_list_v2 on', () => {
  it('mounts the new list and makes none of the old list\'s fleet reads', async () => {
    setPreview('on');
    render(<DevicesPage />);
    expect(await screen.findByTestId('device-list-v2-stub')).toBeInTheDocument();
    await waitFor(() => expect(urlsFetched()).toContain('/orgs'));
    expect(fetchAllDevices).not.toHaveBeenCalled();
    expect(fetchAllNetworkDevices).not.toHaveBeenCalled();
    expect(fetchAllManualAssets).not.toHaveBeenCalled();
    expect(urlsFetched()).not.toContain('/device-groups?includeMemberships=true');
    expect(urlsFetched().some((url) => url.startsWith('/filters/preview'))).toBe(false);
    expect(screen.queryByTestId('device-list')).toBeNull();
    // The page's own filter toolbar belongs to the old list; the new list draws its own.
    expect(screen.queryByTestId('device-filter-toolbar-stub')).toBeNull();
    expect(screen.getByTestId('device-list-v2-stub').getAttribute('data-context')).toBe(JSON.stringify({ scope: 'all' }));
  });

  it('while the new list reports access denied, the page drops its Refresh, Import and Add actions (#14049)', async () => {
    setPreview('on');
    render(<DevicesPage />);
    expect(await screen.findByTestId('device-list-v2-stub')).toBeInTheDocument();
    expect(screen.getByTestId('devices-page-import-rmm')).toBeInTheDocument();
    act(() => listView.props!.onAccessDenied!(true));
    expect(screen.queryByTestId('devices-page-import-rmm')).toBeNull();
    expect(screen.queryByTestId('devices-page-refresh')).toBeNull();
    expect(screen.queryByTestId('devices-page-add-menu-trigger')).toBeNull();
    expect(screen.getByTestId('device-list-v2-stub')).toBeInTheDocument();
    act(() => listView.props!.onAccessDenied!(false));
    expect(screen.getByTestId('devices-page-import-rmm')).toBeInTheDocument();
  });

  it('reads quietly again when a removal that was confirmed on another page has succeeded', async () => {
    render(<DevicesPage />);
    const list = await screen.findByTestId('device-list-v2-stub');
    const before = Number(list.dataset.refreshKey);
    act(() => { window.dispatchEvent(new Event('breeze:devices-removed')); });
    expect(screen.getByTestId('device-list-v2-stub')).toBe(list);
    expect(Number(list.dataset.refreshKey)).toBe(before + 1);
  });

  // #14531: a manual row's name opens its edit dialog, as the earlier list's row did,
  // on the asset's full record: the list row has no notes, purchase date or contact.
  describe('opening a manual row (#14531)', () => {
    const MANUAL = '33333333-3333-4333-8333-333333333333';
    const manualRow = (): DeviceSummary => ({ ...summary(MANUAL, 'UPS closet'), rowId: `manual:${MANUAL}`, class: 'manual', agentId: null });

    it('reads the full record, then opens the edit dialog on it', async () => {
      setPreview('on');
      vi.mocked(fetchWithAuth).mockImplementation(async (url: string) => {
        if (url === '/orgs') return jsonResponse({ data: [{ id: 'org-1', name: 'Org One' }] });
        if (url.startsWith('/devices/manual?')) return jsonResponse({ data: [{ id: MANUAL, notes: 'battery swapped' }] });
        return jsonResponse({ data: [] });
      });
      render(<DevicesPage />);
      await screen.findByTestId('device-list-v2-stub');
      expect(listView.props!.onOpenManualRow).toBeTypeOf('function');
      act(() => listView.props!.onOpenManualRow!(manualRow()));
      const modal = await screen.findByTestId('manual-asset-modal-stub');
      expect(modal).toHaveAttribute('data-notes', 'battery swapped');
      expect(modal).toHaveAttribute('data-read-only', 'false');
      const read = urlsFetched().find((url) => url.startsWith('/devices/manual?'))!;
      const params = new URL(read, 'http://x').searchParams;
      expect(params.get('orgId')).toBe('org-1');
      expect(params.get('search')).toBe('UPS closet');
    });

    it('opens it read-only without devices:write (#14340)', async () => {
      const allGrants = permState.grants;
      permState.grants = new Set(['devices:read']);
      try {
        setPreview('on');
        vi.mocked(fetchWithAuth).mockImplementation(async (url: string) =>
          jsonResponse({ data: url.startsWith('/devices/manual?') ? [{ id: MANUAL }] : [] }));
        render(<DevicesPage />);
        await screen.findByTestId('device-list-v2-stub');
        act(() => listView.props!.onOpenManualRow!(manualRow()));
        expect(await screen.findByTestId('manual-asset-modal-stub')).toHaveAttribute('data-read-only', 'true');
      } finally {
        permState.grants = allGrants;
      }
    });

    it('when the record cannot be read, says so and opens nothing', async () => {
      setPreview('on');
      vi.mocked(fetchWithAuth).mockImplementation(async (url: string) => {
        if (url === '/orgs') return jsonResponse({ data: [{ id: 'org-1', name: 'Org One' }] });
        if (url.startsWith('/devices/manual?')) return jsonResponse({ error: 'boom' }, 500);
        return jsonResponse({ data: [] });
      });
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
      render(<DevicesPage />);
      await screen.findByTestId('device-list-v2-stub');
      act(() => listView.props!.onOpenManualRow!(manualRow()));
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'Failed to load device details' })));
      expect(screen.queryByTestId('manual-asset-modal-stub')).toBeNull();
      consoleError.mockRestore();
    });

    it('when the asset is no longer listed (retired or linked since the page loaded), says so and opens nothing', async () => {
      setPreview('on');
      vi.mocked(fetchWithAuth).mockImplementation(async (url: string) => {
        if (url === '/orgs') return jsonResponse({ data: [{ id: 'org-1', name: 'Org One' }] });
        if (url.startsWith('/devices/manual?')) return jsonResponse({ data: [] });
        return jsonResponse({ data: [] });
      });
      render(<DevicesPage />);
      await screen.findByTestId('device-list-v2-stub');
      act(() => listView.props!.onOpenManualRow!(manualRow()));
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'Failed to load device details' })));
      expect(screen.queryByTestId('manual-asset-modal-stub')).toBeNull();
    });
  });

  // #14316: at 1024 px the full import label squeezed the title to four lines.
  // jsdom has no layout; the browser check measured the boxes. This pins the
  // responsive classes that check relied on.
  it('the header keeps the title on one line at laptop width: short import label below 2xl, buttons do not shrink', async () => {
    setPreview('on');
    render(<DevicesPage />);
    const importButton = await screen.findByTestId('devices-page-import-rmm');
    // The full label stays the accessible name at every width.
    expect(importButton).toHaveAccessibleName('Import custom fields from another RMM');
    const shortLabel = within(importButton).getByText('Import');
    const fullLabel = within(importButton).getByText('Import custom fields from another RMM');
    expect(shortLabel).toHaveClass('2xl:hidden');
    expect(fullLabel).toHaveClass('hidden', '2xl:inline');
    expect(fullLabel).not.toHaveClass('sm:inline');
    // PageHeader wraps the actions beside the title.
    expect(importButton.parentElement).toHaveClass('flex-wrap');
  });

  // #14309: POST /devices/manual, POST /devices/network and both custom-field
  // import routes require devices:write; minting an enrollment key requires
  // organizations:write. A role with neither is offered neither button.
  describe('header Add and Import follow the permissions their routes require (#14309)', () => {
    const allGrants = permState.grants;
    afterEach(() => { permState.grants = allGrants; permState.known = true; });

    it('a read-only user is offered neither, and still gets Refresh', async () => {
      permState.grants = new Set(['devices:read']);
      render(<DevicesPage />);
      expect(await screen.findByTestId('device-list-v2-stub')).toBeInTheDocument();
      expect(screen.getByTestId('devices-page-refresh')).toBeInTheDocument();
      expect(screen.queryByTestId('devices-page-add-menu-trigger')).toBeNull();
      expect(screen.queryByTestId('devices-page-import-rmm')).toBeNull();
    });

    it('devices:write offers Import and both asset entries, without Install agent', async () => {
      permState.grants = new Set(['devices:write']);
      render(<DevicesPage />);
      expect(await screen.findByTestId('devices-page-import-rmm')).toBeInTheDocument();
      fireEvent.click(screen.getByTestId('devices-page-add-menu-trigger'));
      expect(screen.getByTestId('devices-page-add-menu-add-manual-asset')).toBeInTheDocument();
      expect(screen.getByTestId('devices-page-add-menu-network-asset')).toBeInTheDocument();
      expect(screen.queryByTestId('devices-page-add-menu-install-agent')).toBeNull();
    });

    it('#add-device says that only the agent is missing to a person who may add other assets', async () => {
      permState.grants = new Set(['devices:write']);
      history.replaceState(null, '', '/devices#add-device');
      render(<DevicesPage />);
      expect((await screen.findByTestId('devices-add-device-denied')).textContent)
        .toBe("You don't have permission to install an agent. Ask an administrator to install it. You can add other assets with “Add”.");
      expect(screen.getByTestId('devices-page-add-menu-trigger')).toHaveAccessibleName('Add');
    });

    it('#add-device opens nothing without organizations:write (#14340) and says whom to ask', async () => {
      permState.grants = new Set(['devices:read']);
      history.replaceState(null, '', '/devices#add-device');
      render(<DevicesPage />);
      expect(await screen.findByTestId('device-list-v2-stub')).toBeInTheDocument();
      expect(screen.queryByTestId('add-device-modal-stub')).toBeNull();
      expect(screen.getByTestId('devices-add-device-denied')).toHaveTextContent('Ask an administrator to add one.');
      // Another address takes the sentence away.
      window.location.hash = '#add-manual-asset';
      await waitFor(() => expect(screen.queryByTestId('devices-add-device-denied')).toBeNull());
    });

    it('says nothing of it without the address, or while the permissions are not known', async () => {
      permState.grants = new Set(['devices:write']);
      render(<DevicesPage />);
      await screen.findByTestId('device-list-v2-stub');
      expect(screen.queryByTestId('devices-add-device-denied')).toBeNull();
      cleanup();
      permState.grants = new Set();
      permState.known = false;
      history.replaceState(null, '', '/devices#add-device');
      render(<DevicesPage />);
      await screen.findByTestId('device-list-v2-stub');
      expect(screen.queryByTestId('devices-add-device-denied')).toBeNull();
      expect(screen.queryByText(/Ask an administrator/)).toBeNull();
    });

    it('the empty page asks for the first device only from a person who may add one', async () => {
      permState.grants = new Set(['devices:read']);
      render(<DevicesPage />);
      const empty = await screen.findByTestId('devices-list-v2-empty');
      expect(empty).toHaveTextContent('No devices you can see yet. Ask an administrator to add one.');
      expect(within(empty).queryByRole('button')).toBeNull();
      cleanup();
      permState.grants = new Set(['organizations:write']);
      render(<DevicesPage />);
      expect(await screen.findByTestId('devices-list-v2-empty')).toHaveTextContent('adding your first device');
    });

    it('the Add device window hears what the page hears', async () => {
      history.replaceState(null, '', '/devices#add-device');
      render(<DevicesPage />);
      await screen.findByTestId('add-device-modal-stub');
      expect(addDevice.liveEvents).toBeDefined();
      const heard = vi.fn();
      const off = addDevice.liveEvents!.subscribe(heard);
      const event = { type: 'device.enrolled', orgId: 'org-1', siteId: 'site-1', payload: { deviceId: DEV_1, hostname: 'PC-1' } };
      act(() => stream.onEvent?.(event));
      expect(heard).toHaveBeenCalledWith(event);
      off();
    });

    it('organizations:write alone offers only Install agent', async () => {
      permState.grants = new Set(['organizations:write']);
      render(<DevicesPage />);
      fireEvent.click(await screen.findByTestId('devices-page-add-menu-trigger'));
      expect(screen.getByTestId('devices-page-add-menu-install-agent')).toBeInTheDocument();
      expect(screen.queryByTestId('devices-page-add-menu-add-manual-asset')).toBeNull();
      expect(screen.queryByTestId('devices-page-add-menu-network-asset')).toBeNull();
      expect(screen.queryByTestId('devices-page-import-rmm')).toBeNull();
    });

    it.each([
      ['import-definitions', 'rmm-import-stub'],
      ['import-values', 'rmm-import-stub'],
      ['add-network-asset', 'network-asset-modal-close'],
      ['add-manual-asset', 'manual-asset-modal-stub'],
    ])('a #%s link opens its dialog only with devices:write', async (hash, testId) => {
      history.replaceState(null, '', `/devices#${hash}`);
      permState.grants = new Set(['devices:read']);
      const { unmount } = render(<DevicesPage />);
      expect(await screen.findByTestId('device-list-v2-stub')).toBeInTheDocument();
      await waitFor(() => expect(urlsFetched()).toContain('/orgs'));
      expect(screen.queryByTestId(testId)).toBeNull();
      unmount();

      history.replaceState(null, '', `/devices#${hash}`);
      permState.grants = new Set(['devices:write']);
      render(<DevicesPage />);
      expect(await screen.findByTestId(testId)).toBeInTheDocument();
    });
  });

  it('passes the organization scope when one organization is selected', async () => {
    orgStoreState.currentOrgId = 'org-1';
    orgStoreState.allOrgs = false;
    orgStoreState.organizations = [{ id: 'org-1', name: 'Org One' }];
    try {
      setPreview('on');
      render(<DevicesPage />);
      const stub = await screen.findByTestId('device-list-v2-stub');
      expect(JSON.parse(stub.getAttribute('data-context')!)).toEqual({ scope: 'org', orgId: 'org-1' });
    } finally {
      orgStoreState.currentOrgId = null;
      orgStoreState.allOrgs = true;
      orgStoreState.organizations = [];
    }
  });

  it('an action from the new list reaches the page handler with the rows it loaded', async () => {
    setPreview('on');
    render(<DevicesPage />);
    await screen.findByTestId('device-list-v2-stub');
    const row = summary(DEV_1, 'host-alpha');
    act(() => listView.props!.onRowsLoaded!([row]));
    await act(async () => {
      await listView.props!.handlers['run-script']!([row]);
    });
    expect(await screen.findByTestId('pick-script')).toBeInTheDocument();
  });

  it.each([
    ['terminal', `/remote/terminal/${DEV_1}`],
    ['edit-details', `/devices/${DEV_1}#details`],
  ] as const)('opens %s for the selected preview row', async (id, path) => {
    setPreview('on');
    render(<DevicesPage />);
    await screen.findByTestId('device-list-v2-stub');
    const row = summary(DEV_1, 'host-alpha');
    act(() => listView.props!.onRowsLoaded!([row]));
    await act(async () => { await listView.props!.handlers[id]!([row]); });
    expect(navigateTo).toHaveBeenCalledWith(path);
  });

  it('Edit of a manual row opens its full record, and View of a network row its page', async () => {
    const MANUAL = '33333333-3333-4333-8333-333333333333';
    const manual: DeviceSummary = { ...summary(MANUAL, 'UPS closet'), rowId: `manual:${MANUAL}`, class: 'manual', agentId: null };
    const network: DeviceSummary = { ...summary(DEV_1, 'printer-1'), rowId: `network:${DEV_1}`, class: 'network', agentId: null };
    vi.mocked(fetchWithAuth).mockImplementation(async (url: string) =>
      jsonResponse({ data: url.startsWith('/devices/manual?') ? [{ id: MANUAL, notes: 'battery swapped' }] : [] }));
    setPreview('on');
    render(<DevicesPage />);
    await screen.findByTestId('device-list-v2-stub');
    await act(async () => { await listView.props!.handlers.edit!([manual]); });
    expect(await screen.findByTestId('manual-asset-modal-stub')).toHaveAttribute('data-notes', 'battery swapped');
    await act(async () => { await listView.props!.handlers.view!([network]); });
    expect(navigateTo).toHaveBeenCalledWith(`/devices/network/${DEV_1}`);
    expect(showToast).not.toHaveBeenCalled();
  });

  it('asks about one manual asset by its name, and about several by their number', async () => {
    const manual = (id: string, name: string): DeviceSummary => ({ ...summary(id, name), rowId: `manual:${id}`, class: 'manual', agentId: null });
    const rows = [manual('33333333-3333-4333-8333-333333333333', 'UPS closet'), manual(DEV_1, 'Label printer')];
    setPreview('on');
    render(<DevicesPage />);
    await screen.findByTestId('device-list-v2-stub');
    act(() => listView.props!.onRowsLoaded!(rows));
    await act(async () => { await listView.props!.handlers['delete-manual']!([rows[0]!]); });
    expect(await screen.findByRole('dialog', { name: 'Delete UPS closet?' })).toBeInTheDocument();
    expect(screen.queryByTestId('confirm-bulk-delete-manual')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await act(async () => { await listView.props!.handlers['delete-manual']!(rows); });
    expect(await screen.findByTestId('confirm-bulk-delete-manual')).toBeInTheDocument();
  });

  it('the question about one manual asset says whose it is while several organizations are in view', async () => {
    orgStoreState.organizations = [{ id: 'org-1', name: 'Org One' }, { id: 'org-2', name: 'Org Two' }];
    try {
      const id = '33333333-3333-4333-8333-333333333333';
      const manual: DeviceSummary = { ...summary(id, 'UPS closet'), rowId: `manual:${id}`, class: 'manual', agentId: null };
      setPreview('on');
      render(<DevicesPage />);
      await screen.findByTestId('device-list-v2-stub');
      act(() => listView.props!.onRowsLoaded!([manual]));
      await act(async () => { await listView.props!.handlers['delete-manual']!([manual]); });
      expect(await screen.findByRole('dialog', { name: 'Delete UPS closet (Org One)?' })).toBeInTheDocument();
    } finally {
      orgStoreState.organizations = [];
    }
  });

  it('opens the manual asset asked for last, whichever record arrives first', async () => {
    const [first, last] = ['33333333-3333-4333-8333-333333333333', DEV_1];
    const manual = (id: string): DeviceSummary => ({ ...summary(id, id), rowId: `manual:${id}`, class: 'manual', agentId: null });
    const answers: Array<(response: Response) => void> = [];
    vi.mocked(fetchWithAuth).mockImplementation((url: string) => url.startsWith('/devices/manual?')
      ? new Promise<Response>((resolve) => { answers.push(resolve); })
      : Promise.resolve(jsonResponse({ data: [] })));
    setPreview('on');
    render(<DevicesPage />);
    await screen.findByTestId('device-list-v2-stub');
    act(() => { void listView.props!.handlers.edit!([manual(first)]); void listView.props!.handlers.edit!([manual(last)]); });
    await waitFor(() => expect(answers).toHaveLength(2));
    const both = { data: [{ id: first, notes: 'asked first' }, { id: last, notes: 'asked last' }] };
    await act(async () => { answers[1]!(jsonResponse(both)); });
    await act(async () => { answers[0]!(jsonResponse(both)); });
    expect(await screen.findByTestId('manual-asset-modal-stub')).toHaveAttribute('data-notes', 'asked last');
  });

  it('does not act on a row the new list never handed over', async () => {
    setPreview('on');
    render(<DevicesPage />);
    await screen.findByTestId('device-list-v2-stub');
    await act(async () => {
      await listView.props!.handlers['run-script']!([summary(DEV_1, 'host-alpha')]);
    });
    expect(screen.queryByTestId('pick-script')).toBeNull();
  });

  it('a confirmed "all matching" reboot sends the resolved ids, including devices on pages never shown', async () => {
    setPreview('on');
    vi.mocked(sendBulkCommand).mockResolvedValue({ commands: [{}, {}], failed: [], skipped: [] } as never);
    render(<DevicesPage />);
    await screen.findByTestId('device-list-v2-stub');
    const row = summary(DEV_1, 'host-alpha');
    act(() => listView.props!.onRowsLoaded!([row]));
    await act(async () => {
      await listView.props!.onMatchingTargets!('reboot', { deviceIds: [DEV_1, OFF_PAGE], knownRows: [row] });
    });
    expect(sendBulkCommand).toHaveBeenCalledWith([DEV_1, OFF_PAGE], 'reboot');
  });

  it('an "all matching" reboot that already waits on one device never shown does not name it by its id', async () => {
    vi.mocked(sendBulkCommand).mockResolvedValueOnce({
      commands: [], failed: [], skipped: [{ deviceId: OFF_PAGE, code: 'ALREADY_PENDING', commandId: 'c1' }],
    } as never);
    setPreview('on');
    render(<DevicesPage />);
    await screen.findByTestId('device-list-v2-stub');
    await act(async () => {
      await listView.props!.onMatchingTargets!('reboot', { deviceIds: [OFF_PAGE], knownRows: [] });
    });
    expect(showToast).toHaveBeenCalledWith({
      type: 'warning',
      message: "A reboot is already waiting for 1 device; you can cancel it under Queued actions on the device's Overview tab.",
    });
  });

  // #13204: the list's matching confirm carries the BitLocker box; its answer
  // reaches the request only for a restart.
  it.each([
    ['reboot', 'reboot'],
    ['reboot-safe-mode', 'reboot_safe_mode'],
  ] as const)('a confirmed "all matching" %s with the BitLocker box ticked carries bitLockerChoice none', async (id, command) => {
    setPreview('on');
    vi.mocked(sendBulkCommand).mockResolvedValue({ commands: [{}, {}], failed: [], skipped: [] } as never);
    render(<DevicesPage />);
    await screen.findByTestId('device-list-v2-stub');
    await act(async () => {
      await listView.props!.onMatchingTargets!(id, { deviceIds: [OFF_PAGE], knownRows: [], bitLockerChoice: 'none' });
    });
    expect(sendBulkCommand).toHaveBeenCalledWith([OFF_PAGE], command, undefined, { bitLockerChoice: 'none' });
  });

  it('a stray BitLocker choice on an "all matching" Shutdown is not sent', async () => {
    setPreview('on');
    vi.mocked(sendBulkCommand).mockResolvedValue({ commands: [{}], failed: [], skipped: [] } as never);
    render(<DevicesPage />);
    await screen.findByTestId('device-list-v2-stub');
    await act(async () => {
      await listView.props!.onMatchingTargets!('shutdown', { deviceIds: [OFF_PAGE], knownRows: [], bitLockerChoice: 'none' });
    });
    expect(vi.mocked(sendBulkCommand).mock.calls[0]).toEqual([[OFF_PAGE], 'shutdown']);
  });

  it('a confirmed "all matching" script run opens the picker for every resolved device', async () => {
    setPreview('on');
    render(<DevicesPage />);
    await screen.findByTestId('device-list-v2-stub');
    await act(async () => {
      await listView.props!.onMatchingTargets!('run-script', { deviceIds: [OFF_PAGE], knownRows: [] });
    });
    expect(await screen.findByTestId('pick-script')).toBeInTheDocument();
  });

  it('a confirmed "all matching" message opens the message dialog for the resolved devices', async () => {
    setPreview('on');
    render(<DevicesPage />);
    await screen.findByTestId('device-list-v2-stub');
    await act(async () => {
      await listView.props!.onMatchingTargets!('send-message', { deviceIds: [OFF_PAGE], knownRows: [] });
    });
    expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
  });

  it('a confirmed "all matching" manual-asset delete asks first and sends no agent command', async () => {
    setPreview('on');
    render(<DevicesPage />);
    await screen.findByTestId('device-list-v2-stub');
    await act(async () => {
      await listView.props!.onMatchingTargets!('delete-manual', { deviceIds: [OFF_PAGE], knownRows: [] });
    });
    expect(await screen.findByTestId('confirm-bulk-delete-manual')).toBeInTheDocument();
    expect(sendBulkCommand).not.toHaveBeenCalled();
  });

  it('a one-organization action whose organization cannot be told says so and runs nothing', async () => {
    setPreview('on');
    render(<DevicesPage />);
    await screen.findByTestId('device-list-v2-stub');
    await act(async () => {
      await listView.props!.onMatchingTargets!('add-to-group', { deviceIds: [OFF_PAGE], knownRows: [] });
    });
    expect(showToast).toHaveBeenCalledWith({
      type: 'error',
      message: 'The organization of the matching devices could not be determined. Tick the devices on the page instead.',
    });
  });

  it('hands over connect, terminal, edit details and every bulk action including Compare while device_compare is previewed', async () => {
    useFeaturesStore.setState({
      loaded: true,
      configOk: true,
      previewFeatures: ['device_list_v2', 'device_compare'],
      load: async () => {},
    } as never);
    render(<DevicesPage />);
    const stub = await screen.findByTestId('device-list-v2-stub');
    expect(stub.getAttribute('data-handlers')!.split(',')).toEqual(
      [...DEVICE_STANDARD_BULK_ACTION_IDS, 'terminal', 'edit-details', 'connect', 'connect-with', 'view', 'edit'].sort(),
    );
  });

  it('hands over no Compare handler while device_compare is not previewed', async () => {
    setPreview('on');
    render(<DevicesPage />);
    const stub = await screen.findByTestId('device-list-v2-stub');
    const handlers = stub.getAttribute('data-handlers')!.split(',');
    expect(handlers).toContain('reboot');
    expect(handlers).toContain('run-script');
    expect(handlers).not.toContain('compare');
  });

  it('the header Refresh reads the new list again instead of the whole fleet', async () => {
    setPreview('on');
    render(<DevicesPage />);
    const stub = await screen.findByTestId('device-list-v2-stub');
    expect(stub.getAttribute('data-refresh-key')).toBe('0');
    fireEvent.click(screen.getByTestId('devices-page-refresh'));
    await waitFor(() => expect(screen.getByTestId('device-list-v2-stub').getAttribute('data-refresh-key')).toBe('1'));
    expect(fetchAllDevices).not.toHaveBeenCalled();
  });

  it('the grid view draws the new list\'s page as cards, without the whole-fleet read', async () => {
    setPreview('on');
    render(<DevicesPage />);
    await screen.findByTestId('device-list-v2-stub');
    expect(listView.props!.gridCard).toBeUndefined();
    fireEvent.click(screen.getByRole('button', { name: 'Grid view' }));
    await waitFor(() => expect(listView.props!.gridCard).toBeInstanceOf(Function));
    expect(screen.getByTestId('device-list-v2-stub')).toBeInTheDocument();
    expect(screen.queryByTestId('device-grid-header-strip')).toBeNull();
    expect(fetchAllDevices).not.toHaveBeenCalled();
  });
});

// Multi-boot groups fold offline boot profiles out of sight, so only the lists
// the earlier list drew them on do it: the Devices page and an organization's
// Devices list (#14464). The setting that governs them is in the page's menu.
describe('DevicesPage — multi-boot groups and "Collapse linked inactive profiles" (#14464)', () => {
  const openMore = async () => {
    fireEvent.click(screen.getByTestId('devices-page-more'));
    return screen.findByTestId('devices-page-collapse-linked');
  };

  it('the Devices page and an organization\'s Devices list draw multi-boot groups; a hosted list does not', async () => {
    setPreview('off');
    render(<DevicesPage />);
    await screen.findByTestId('device-list-v2-stub');
    expect(listView.props!.multibootGroups).toBe(true);
    cleanup();

    listView.props = null;
    render(<PinnedDeviceList orgId="org-1" orgName="Org One" list={{ testId: 'org-devices' }} />);
    await screen.findByTestId('device-list-v2-stub');
    expect(listView.props!.multibootGroups).toBe(true);
    // A pinned list has no page header: its "More actions" menu is the toolbar's end (#14506).
    expect(listView.props!.toolbarEnd).toBeTruthy();
    cleanup();

    listView.props = null;
    render(<HostedDeviceList context={{ scope: 'all' }} list={{ testId: 'security-devices' }} />);
    await screen.findByTestId('device-list-v2-stub');
    expect(listView.props!.multibootGroups).toBe(false);
    // A list that does not fold profiles gets no menu for the setting.
    expect(listView.props!.toolbarEnd).toBeUndefined();
  });

  it('a pinned list forwards its preset to the list (#14516)', async () => {
    setPreview('off');
    const preset = { filter: { operator: 'AND' as const, conditions: [{ field: 'siteId', operator: 'equals' as const, value: 'site-1' }] }, label: 'Site: Main' };
    render(<PinnedDeviceList orgId="org-1" orgName="Org One" list={{ testId: 'site-devices', preset }} />);
    await screen.findByTestId('device-list-v2-stub');
    expect(listView.props!.preset).toEqual(preset);
  });

  it('the overflow menu shows the stored setting, and choosing it stores the other value', async () => {
    setPreview('off');
    writeLinkedProfileCollapsePreference('off');
    render(<DevicesPage />);
    await screen.findByTestId('device-list-v2-stub');

    const item = await openMore();
    expect(item).toHaveAttribute('role', 'menuitemcheckbox');
    expect(item).toHaveTextContent('Collapse linked inactive profiles');
    expect(item).toHaveAttribute('aria-checked', 'false');
    fireEvent.click(item);
    expect(readLinkedProfileCollapsePreference()).toBe('on');
    expect(window.localStorage.getItem(LINKED_PROFILE_COLLAPSE_STORAGE_KEY)).toBe('on');

    expect(await openMore()).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(screen.getByTestId('devices-page-collapse-linked'));
    expect(readLinkedProfileCollapsePreference()).toBe('off');
  });

  it('follows a change made elsewhere (another tab or page) while open', async () => {
    setPreview('off');
    render(<DevicesPage />);
    await screen.findByTestId('device-list-v2-stub');
    expect(await openMore()).toHaveAttribute('aria-checked', 'true');
    fireEvent.keyDown(screen.getByTestId('devices-page-collapse-linked'), { key: 'Escape' });
    act(() => writeLinkedProfileCollapsePreference('off'));
    expect(await openMore()).toHaveAttribute('aria-checked', 'false');
  });
});

describe('DevicesPage — "Show removed devices"', () => {
  const item = async () => {
    fireEvent.click(screen.getByTestId('devices-page-more'));
    return screen.findByTestId('devices-page-show-removed');
  };

  it('is off at first; choosing it asks the list for removed devices and keeps the choice in the address', async () => {
    setPreview('off');
    history.replaceState(null, '', '/devices#q=front&view=grid');
    render(<DevicesPage />);
    await screen.findByTestId('device-list-v2-stub');
    expect(listView.props!.includeDecommissioned).toBe(false);

    const off = await item();
    expect(off).toHaveAttribute('role', 'menuitemcheckbox');
    expect(off).toHaveTextContent('Show removed devices');
    expect(off).toHaveAttribute('aria-checked', 'false');
    fireEvent.click(off);
    expect(listView.props!.includeDecommissioned).toBe(true);
    expect(window.location.hash).toBe('#q=front&view=grid&removed=1');

    const on = await item();
    expect(on).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(on);
    expect(listView.props!.includeDecommissioned).toBe(false);
    expect(window.location.hash).toBe('#q=front&view=grid');
  });

  it('a link that names it opens the list with removed devices from its first read', async () => {
    setPreview('off');
    history.replaceState(null, '', '/devices#removed=1&page=3');
    const seen: unknown[] = [];
    listView.onRender = (props) => seen.push(props.includeDecommissioned);
    render(<DevicesPage />);
    await screen.findByTestId('device-list-v2-stub');
    listView.onRender = undefined;
    expect(new Set(seen)).toEqual(new Set([true]));
  });

  it('an organization\'s list keeps its own choice under its own prefix; a hosted list has none', async () => {
    history.replaceState(null, '', '/organizations/org-1#devices&removed=1');
    render(<PinnedDeviceList orgId="org-1" orgName="Org One" list={{ testId: 'org-devices', hashPrefix: 'devices' }} />);
    await screen.findByTestId('device-list-v2-stub');
    expect(listView.props!.includeDecommissioned).toBe(false);
    fireEvent.click(await item());
    expect(listView.props!.includeDecommissioned).toBe(true);
    expect(window.location.hash).toBe('#devices&removed=1&devices.removed=1');
    cleanup();

    render(<HostedDeviceList context={{ scope: 'all' }} list={{ testId: 'security-devices' }} />);
    await screen.findByTestId('device-list-v2-stub');
    expect(listView.props!.includeDecommissioned).toBe(false);
  });
});
