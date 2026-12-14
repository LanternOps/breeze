import '@/lib/i18n';

import { useState } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceSummary } from '@breeze/shared';

import DevicesPage from './DevicesPage';
import { fetchWithAuth, handleSessionExpired } from '../../stores/auth';
import { fetchAllDevices, fetchAllNetworkDevices, fetchAllManualAssets } from '../../lib/devicesFetch';
import { useFeaturesStore } from '../../stores/featuresStore';
import type { DeviceListViewProps } from './list/DeviceListView';
import { executeScript } from '../../services/deviceActions';
import { showToast } from '../shared/Toast';
import { moveDevicesToSite } from './bulkSiteMove';
import { BULK_GROUP_MEMBERSHIP_CAP, BULK_SITE_MOVE_CAP } from './bulkActionGating';

// Preview-mode (device_list_v2) ports of the page-level flow suites:
// DevicesPage.{deepLink,groupMembership,moveSite,orgScope,postCreateHandoff,
// returnRefresh,scriptRunAs}.test.tsx. The new list is a stand-in that records
// what the page hands it; the page's own handlers, dialogs and org gating are live.

const flagState = vi.hoisted(() => ({
  ENABLE_NETWORK_DEVICES_IN_LIST: true,
  ENABLE_ENDPOINT_AV_FEATURES: false,
  ENABLE_ENDPOINT_MESSAGING: true,
}));
vi.mock('@/lib/featureFlags', () => flagState);

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  handleSessionExpired: vi.fn(),
}));

vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: () => true }),
}));

vi.mock('../../lib/devicesFetch', () => ({
  fetchAllDevices: vi.fn(),
  fetchAllNetworkDevices: vi.fn(),
  fetchAllManualAssets: vi.fn(),
}));

// Captures the page's own onEvent so a test can deliver a real-time event.
type DeviceEvent = { type: string; payload: Record<string, unknown> };
const eventStream = vi.hoisted(() => ({
  onEvent: null as null | ((event: { type: string; payload: Record<string, unknown> }) => void),
}));
vi.mock('../../hooks/useEventStream', () => ({
  useEventStream: (opts: { onEvent: (event: DeviceEvent) => void }) => {
    eventStream.onEvent = opts.onEvent;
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
  fetchRemovalConfig: vi.fn(async () => ({ uninstallDrainWindowHours: 72 })),
  bulkRestoreDevices: vi.fn(),
  startBulkPurge: vi.fn(),
  fetchPurgeRun: vi.fn(),
  PURGE_POLL_INTERVAL_MS: 2000,
  BulkPurgeRejectedError: class BulkPurgeRejectedError extends Error {
    rejected: unknown[] = [];
  },
}));

vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('@/lib/orgSwitch', () => ({ applyOrgSwitch: vi.fn(async () => {}) }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

// A REACTIVE stand-in for the org store (the page's org gating re-renders on a
// change: first load after login, a failure and its recovery, an org switch).
// Selector-aware like the real store; `selectOrganization` is what the deep
// link's hash adoption calls.
type OrgRec = { id: string; name: string };
type OrgState = {
  currentOrgId: string | null;
  currentPartnerId: string | null;
  allOrgs: boolean;
  lastOrgId: string | null;
  organizations: OrgRec[];
  organizationsLoaded: boolean;
  error: string | null;
  selectOrganization: (id: string) => void;
};
const orgStore = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const holder = { state: null as unknown as OrgState, selected: [] as string[] };
  const baseline = () => ({
    currentOrgId: null as string | null,
    currentPartnerId: null as string | null,
    allOrgs: true,
    lastOrgId: null as string | null,
    organizations: [] as OrgRec[],
    organizationsLoaded: true,
    error: null as string | null,
  });
  const set = (patch: Partial<OrgState>) => {
    holder.state = { ...holder.state, ...patch };
    listeners.forEach((l) => l());
  };
  const reset = () => {
    holder.selected = [];
    holder.state = {
      ...baseline(),
      selectOrganization: (id: string) => {
        holder.selected.push(id);
        set({ currentOrgId: id, allOrgs: false });
      },
    };
    listeners.forEach((l) => l());
  };
  reset();
  return { holder, listeners, set, reset };
});
vi.mock('../../stores/orgStore', async () => {
  const { useSyncExternalStore } = await import('react');
  return {
    useOrgStore: Object.assign(
      (selector?: (s: OrgState) => unknown) =>
        useSyncExternalStore(
          (cb) => {
            orgStore.listeners.add(cb);
            return () => orgStore.listeners.delete(cb);
          },
          () => (selector ? selector(orgStore.holder.state) : orgStore.holder.state),
        ),
      { getState: () => orgStore.holder.state },
    ),
  };
});

vi.mock('./filterUrl', () => ({
  decodeFilterFromHash: vi.fn(() => null),
  writeFilterToHash: vi.fn(),
  isFiltersV2Enabled: vi.fn(() => true),
}));

// Presentational / heavy children — not under test. The real ScriptPickerModal
// stays mounted (scriptRunAs), as does the page's own confirm dialog.
vi.mock('./AddDeviceModal', () => ({ default: () => null }));
vi.mock('./ManualAssetModal', () => ({ default: () => null }));
vi.mock('./LinkVmHostModal', () => ({ default: () => null }));
vi.mock('../filters/DeviceFilterBar', () => ({ DeviceFilterBar: () => null }));
vi.mock('./DeviceFilterToolbar', () => ({ DeviceFilterToolbar: () => null }));
vi.mock('../shared/ProgressBar', () => ({ default: () => null }));
vi.mock('./DeviceList', () => ({ default: () => <div data-testid="device-list" /> }));

// The stateful fake from postCreateHandoff: its own `created` state only
// survives if the SAME instance stays mounted across the page's refresh.
vi.mock('./AddNetworkAssetModal', () => ({
  default: ({ isOpen, onCreated }: { isOpen: boolean; onClose: () => void; onCreated?: (assetId: string) => void }) => {
    const [created, setCreated] = useState(false);
    if (!isOpen) return null;
    if (created) return <div data-testid="asset-post-create">hand-off panel</div>;
    return (
      <button
        type="button"
        data-testid="fake-asset-create"
        onClick={() => {
          setCreated(true);
          onCreated?.('asset-1');
        }}
      >
        create
      </button>
    );
  },
}));

type StubDevice = { id: string; hostname: string; orgId: string; siteId: string };
const captured = vi.hoisted(() => ({
  change: null as null | Record<string, any>,
  group: null as null | Record<string, any>,
}));
vi.mock('./ChangeSiteModal', () => ({
  default: (props: any) => {
    captured.change = props;
    if (!props.isOpen) return null;
    const devices: StubDevice[] = props.devices ?? [props.device];
    return (
      <div
        data-testid="change-site-modal-stub"
        data-variant={props.devices ? 'bulk' : 'single'}
        data-ids={devices.map((d) => d.id).join(',')}
        data-sites={devices.map((d) => d.siteId).join(',')}
        data-orgs={devices.map((d) => d.orgId).join(',')}
      />
    );
  },
}));
vi.mock('./BulkGroupMembershipDialog', () => ({
  default: (props: any) => {
    captured.group = props;
    return (
      <div
        data-testid="group-membership-dialog-stub"
        data-mode={props.mode}
        data-ids={props.devices.map((d: StubDevice) => d.id).join(',')}
        data-orgs={props.devices.map((d: StubDevice) => d.orgId).join(',')}
      />
    );
  },
}));

vi.mock('./DeviceCard', () => ({
  default: ({ device, onAction }: { device: { id: string; hostname: string }; onAction?: (action: string, device: unknown) => void }) => (
    <div data-testid={`device-card-${device.id}`}>
      {device.hostname}
      <button type="button" aria-label="card move site" data-testid={`card-move-site-${device.id}`} onClick={() => onAction?.('move-site', device)} />
      <button type="button" aria-label="card run script" data-testid={`card-run-script-${device.id}`} onClick={() => onAction?.('run-script', device)} />
    </div>
  ),
}));

// The new list stand-in. Records every context it was mounted with, and the
// grid's cards for the rows the test "loaded".
const listView = vi.hoisted(() => ({
  props: null as null | DeviceListViewProps,
  contexts: [] as string[],
  gridRows: [] as unknown[],
}));
vi.mock('./list/DeviceListView', () => ({
  DeviceListView: (props: DeviceListViewProps) => {
    listView.props = props;
    listView.contexts.push(JSON.stringify(props.context));
    return (
      <div
        data-testid="device-list-v2-stub"
        data-refresh-key={String(props.refreshKey ?? 0)}
        data-context={JSON.stringify(props.context)}
      >
        <div data-testid="stub-toolbar-end">{props.toolbarEnd}</div>
        {props.gridCard ? listView.gridRows.map((row) => props.gridCard!(row as never)) : null}
      </div>
    );
  },
}));

const DEV_1 = '11111111-1111-4111-8111-111111111111';
const DEV_2 = '22222222-2222-4222-8222-222222222222';
const OFF_1 = '33333333-3333-4333-8333-333333333333';
const OFF_2 = '44444444-4444-4444-8444-444444444444';
const ORG_FROM_HASH = '0f8fad5b-d9cb-469f-a165-70867728950e';

const ORG_A: OrgRec = { id: 'org-a', name: 'Org A' };
const ORG_B: OrgRec = { id: 'org-b', name: 'Org B' };

function jsonResponse(payload: unknown, status = 200) {
  return { ok: status < 400, status, json: async () => payload } as unknown as Response;
}

function summary(id: string, hostname: string, over: Partial<DeviceSummary> = {}): DeviceSummary {
  return {
    rowId: `agent:${id}`, id, class: 'agent', orgId: 'org-1', orgName: 'Org One', siteId: 'site-1', siteName: 'Main',
    agentId: 'a1', hostname, displayName: null, status: 'online', os: 'linux', osVersion: '6', osBuild: null,
    architecture: null, deviceRole: 'workstation', isHeadless: null, pendingReboot: null, cpuPercent: null,
    ramPercent: null, batteryStatus: null, cpuModel: null, cpuCores: null, ramTotalMb: null, diskTotalGb: null,
    serialNumber: null, productSku: null, hardwareModel: null, lastSeenAt: null, enrolledAt: null,
    agentVersion: null, watchdogVersion: null, helperVersion: null, agentServerUrl: null, wanIp: null, lanIp: null,
    tags: [], lastUser: null, uptimeSeconds: null, desktopAccess: null, activeVpns: null, reliabilityScore: null,
    hardwareHealth: null, linkGroupId: null, linkGroupRole: null,
    ...over,
  };
}

let seq = 0;
function row(orgId = 'org-1', siteId = 'site-1'): DeviceSummary {
  seq += 1;
  const id = `55555555-5555-4555-8555-${String(seq).padStart(12, '0')}`;
  return summary(id, `host-${seq}`, { orgId, siteId });
}

const SCRIPTS = [
  { id: 'script-user', name: 'Whoami As User', language: 'bash', category: 'General', osTypes: ['linux'], runAs: 'user' },
  { id: 'script-system', name: 'Whoami As System', language: 'bash', category: 'General', osTypes: ['linux'], runAs: 'system' },
];

const SITES = [
  { id: 'site-9', orgId: 'org-9', name: 'Nine HQ' },
  { id: 'site-8', orgId: 'org-9', name: 'Nine Annex' },
];

const urlsFetched = () => vi.mocked(fetchWithAuth).mock.calls.map(([url]) => String(url));
const unknownActionToasted = () =>
  vi.mocked(showToast).mock.calls.some(([t]) => /unknown/i.test(String(t.message)));

function setPreview() {
  useFeaturesStore.setState({
    loaded: true,
    configOk: true,
    previewFeatures: ['device_list_v2'],
    load: async () => {},
  } as never);
}

function emitDeviceEvent(event: DeviceEvent) {
  if (!eventStream.onEvent) throw new Error('useEventStream never received an onEvent handler');
  eventStream.onEvent(event);
}

async function settle() {
  for (let i = 0; i < 3; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  await act(async () => { await new Promise((r) => setTimeout(r, 60)); });
}

/** Mount the page in preview mode and hand the stand-in list its page of rows. */
async function mount(rows: DeviceSummary[] = []) {
  setPreview();
  render(<DevicesPage />);
  await screen.findByTestId('device-list-v2-stub');
  if (rows.length) {
    listView.gridRows = rows;
    act(() => listView.props!.onRowsLoaded!(rows));
  }
  return rows;
}
const handler = (id: string) => listView.props!.handlers[id as keyof DeviceListViewProps['handlers']]!;

beforeEach(() => {
  vi.clearAllMocks();
  seq = 0;
  listView.props = null;
  listView.contexts = [];
  listView.gridRows = [];
  captured.change = null;
  captured.group = null;
  eventStream.onEvent = null;
  orgStore.reset();
  window.localStorage.clear();
  history.replaceState(null, '', '/devices');
  window.location.hash = '';
  vi.mocked(fetchAllDevices).mockResolvedValue({ data: [] } as never);
  vi.mocked(fetchAllNetworkDevices).mockResolvedValue({ data: [], total: 0, pagesWalked: 1 } as never);
  vi.mocked(fetchAllManualAssets).mockResolvedValue({ data: [], total: 0, pagesWalked: 1 } as never);
  vi.mocked(fetchWithAuth).mockImplementation(async (url: string) => {
    const u = String(url);
    if (u === '/orgs') return jsonResponse({ data: [{ id: 'org-1', name: 'Org One' }] });
    if (u.startsWith('/orgs/sites')) return jsonResponse({ data: SITES, pagination: { total: SITES.length } });
    if (u.startsWith('/scripts')) return jsonResponse(SCRIPTS);
    return jsonResponse({ data: [] });
  });
  vi.mocked(executeScript).mockImplementation(async (_scriptId, deviceIds) => ({
    requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    status: 'queued',
    targets: (deviceIds as string[]).map((requestedDeviceId, index) => ({
      requestedDeviceId,
      admission: 'admitted' as const,
      executionId: `execution-${index + 1}`,
    })),
  }) as never);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (document as unknown as Record<string, unknown>).visibilityState;
  window.location.hash = '';
});

// ---------------------------------------------------------------------------
// deepLink — the hash orgId is adopted; the filter preview does not exist here.
// ---------------------------------------------------------------------------
describe('DevicesPage (device_list_v2) — deep link (#3205 W06)', () => {
  it('adopts the org from the hash: the new list is handed that org and never a different one', async () => {
    orgStore.set({ currentOrgId: 'a-different-org', allOrgs: false, organizations: [{ id: 'a-different-org', name: 'Other' }] });
    window.location.hash = `#orgId=${ORG_FROM_HASH}`;
    await mount();
    await waitFor(() =>
      expect(JSON.parse(screen.getByTestId('device-list-v2-stub').getAttribute('data-context')!)).toEqual({ scope: 'org', orgId: ORG_FROM_HASH }),
    );
    expect(orgStore.holder.selected).toEqual([ORG_FROM_HASH]);
    // The layout-effect adoption lands before the list is ever handed the stale org.
    expect(listView.contexts.every((c) => c === JSON.stringify({ scope: 'org', orgId: ORG_FROM_HASH }))).toBe(true);
  });

  it('removes only the adopted orgId fragment while preserving the other fragments (filtersV2)', async () => {
    orgStore.set({ currentOrgId: 'a-different-org', allOrgs: false, organizations: [{ id: 'a-different-org', name: 'Other' }] });
    window.location.hash = `#orgId=${ORG_FROM_HASH}&filtersV2=abc`;
    await mount();
    await waitFor(() => expect(window.location.hash).not.toContain('orgId='));
    expect(window.location.hash).toContain('filtersV2=abc');
  });

  it('a hash with no orgId leaves the current org alone', async () => {
    orgStore.set({ currentOrgId: 'a-different-org', allOrgs: false, organizations: [{ id: 'a-different-org', name: 'Other' }] });
    window.location.hash = '#filtersV2=abc';
    await mount();
    await settle();
    expect(orgStore.holder.selected).toEqual([]);
    expect(JSON.parse(screen.getByTestId('device-list-v2-stub').getAttribute('data-context')!)).toEqual({ scope: 'org', orgId: 'a-different-org' });
  });

  it('never posts the filter to /filters/preview (the new list filters on the server)', async () => {
    window.location.hash = `#orgId=${ORG_FROM_HASH}&filtersV2=abc`;
    await mount();
    await settle();
    expect(urlsFetched().some((u) => u.startsWith('/filters/preview'))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// groupMembership
// ---------------------------------------------------------------------------
describe('DevicesPage (device_list_v2) — bulk group membership dispatch', () => {
  it.each([
    ['add-to-group', 'add'],
    ['remove-from-group', 'remove'],
  ])('%s opens the dialog in %s mode with the ticked agents, not the unknown-bulk toast', async (action, mode) => {
    const rows = await mount([row(), row('org-1', 'site-2')]);
    await act(async () => { await handler(action)(rows); });
    const dialog = await screen.findByTestId('group-membership-dialog-stub');
    expect(dialog.dataset.mode).toBe(mode);
    expect(dialog.dataset.ids).toBe(rows.map((r) => r.id).join(','));
    expect(unknownActionToasted()).toBe(false);
  });

  it('refuses a mixed-org selection without opening the dialog', async () => {
    const rows = await mount([row('org-1'), row('org-2')]);
    await act(async () => { await handler('add-to-group')(rows); });
    expect(screen.queryByTestId('group-membership-dialog-stub')).toBeNull();
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'error', message: 'Selected devices belong to more than one organization',
    }));
  });

  it(`refuses more than ${BULK_GROUP_MEMBERSHIP_CAP} agents without opening the dialog (never chunks)`, async () => {
    const rows = await mount(Array.from({ length: BULK_GROUP_MEMBERSHIP_CAP + 1 }, () => row()));
    await act(async () => { await handler('remove-from-group')(rows); });
    expect(screen.queryByTestId('group-membership-dialog-stub')).toBeNull();
    expect(showToast).toHaveBeenCalledWith({
      type: 'error',
      message: `Select at most ${BULK_GROUP_MEMBERSHIP_CAP} devices to change group membership at once`,
    });
  });

  it('wires the dialog to the session-expiry handler and makes the new list read again when it is done', async () => {
    const rows = await mount([row()]);
    await act(async () => { await handler('add-to-group')(rows); });
    await screen.findByTestId('group-membership-dialog-stub');
    expect(captured.group!.onUnauthorized).toBe(handleSessionExpired);
    expect(screen.getByTestId('device-list-v2-stub').getAttribute('data-refresh-key')).toBe('0');
    await act(async () => { captured.group!.onDone(); });
    await waitFor(() => expect(screen.getByTestId('device-list-v2-stub').getAttribute('data-refresh-key')).toBe('1'));
    expect(fetchAllDevices).not.toHaveBeenCalled();
  });

  describe('select all matching', () => {
    it('a one-organization selection takes its organization from the org context, for devices on pages never shown', async () => {
      orgStore.set({ currentOrgId: 'org-9', allOrgs: false, organizations: [{ id: 'org-9', name: 'Org Nine' }] });
      await mount();
      await act(async () => {
        await listView.props!.onMatchingTargets!('add-to-group', { deviceIds: [OFF_1, OFF_2], knownRows: [] });
      });
      const dialog = await screen.findByTestId('group-membership-dialog-stub');
      expect(dialog.dataset.mode).toBe('add');
      expect(dialog.dataset.ids).toBe([OFF_1, OFF_2].join(','));
      expect(dialog.dataset.orgs).toBe('org-9,org-9');
    });

    it('under All organizations the organization comes from a known row, and applies to the unseen devices too', async () => {
      const known = summary(DEV_1, 'host-known', { orgId: 'org-7' });
      await mount([known]);
      await act(async () => {
        await listView.props!.onMatchingTargets!('remove-from-group', { deviceIds: [DEV_1, OFF_1], knownRows: [known] });
      });
      const dialog = await screen.findByTestId('group-membership-dialog-stub');
      expect(dialog.dataset.mode).toBe('remove');
      expect(dialog.dataset.ids).toBe([DEV_1, OFF_1].join(','));
      expect(dialog.dataset.orgs).toBe('org-7,org-7');
    });

    it(`refuses a resolved set over ${BULK_GROUP_MEMBERSHIP_CAP} without opening the dialog`, async () => {
      orgStore.set({ currentOrgId: 'org-9', allOrgs: false, organizations: [{ id: 'org-9', name: 'Org Nine' }] });
      await mount();
      const ids = Array.from({ length: BULK_GROUP_MEMBERSHIP_CAP + 1 }, (_, i) => `66666666-6666-4666-8666-${String(i).padStart(12, '0')}`);
      await act(async () => {
        await listView.props!.onMatchingTargets!('add-to-group', { deviceIds: ids, knownRows: [] });
      });
      expect(screen.queryByTestId('group-membership-dialog-stub')).toBeNull();
      expect(showToast).toHaveBeenCalledWith({
        type: 'error',
        message: `Select at most ${BULK_GROUP_MEMBERSHIP_CAP} devices to change group membership at once`,
      });
    });
  });
});

// ---------------------------------------------------------------------------
// moveSite
// ---------------------------------------------------------------------------
describe('DevicesPage (device_list_v2) — move-site dispatch', () => {
  it('the grid card action opens the single-device ChangeSiteModal, not the unknown-action toast', async () => {
    const rows = await mount([row()]);
    fireEvent.click(screen.getByRole('button', { name: 'Grid view' }));
    fireEvent.click(await screen.findByTestId(`card-move-site-${rows[0]!.id}`));
    const modal = await screen.findByTestId('change-site-modal-stub');
    expect(modal.dataset.variant).toBe('single');
    expect(modal.dataset.ids).toBe(rows[0]!.id);
    expect(unknownActionToasted()).toBe(false);
  });

  it('the bulk action opens the bulk ChangeSiteModal with the ticked agents, not the unknown-bulk toast', async () => {
    const rows = await mount([row(), row('org-1', 'site-2')]);
    await act(async () => { await handler('move-site')(rows); });
    const modal = await screen.findByTestId('change-site-modal-stub');
    expect(modal.dataset.variant).toBe('bulk');
    expect(modal.dataset.ids).toBe(rows.map((r) => r.id).join(','));
    expect(modal.dataset.sites).toBe('site-1,site-2');
    expect(unknownActionToasted()).toBe(false);
  });

  it('refuses a mixed-org bulk selection without opening the modal', async () => {
    const rows = await mount([row('org-1'), row('org-2')]);
    await act(async () => { await handler('move-site')(rows); });
    expect(screen.queryByTestId('change-site-modal-stub')).toBeNull();
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'error', message: 'Selected devices belong to more than one organization',
    }));
  });

  it(`refuses more than ${BULK_SITE_MOVE_CAP} agents without opening the modal (never chunks)`, async () => {
    const rows = await mount(Array.from({ length: BULK_SITE_MOVE_CAP + 1 }, () => row()));
    await act(async () => { await handler('move-site')(rows); });
    expect(screen.queryByTestId('change-site-modal-stub')).toBeNull();
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    expect(urlsFetched().some((url) => url === '/devices/bulk/site')).toBe(false);
  });

  describe('select all matching', () => {
    it('moveFacts reach the modal as each device\'s current site, and the move request carries them as expectedSiteId', async () => {
      orgStore.set({ currentOrgId: 'org-9', allOrgs: false, organizations: [{ id: 'org-9', name: 'Org Nine' }] });
      await mount();
      await act(async () => {
        await listView.props!.onMatchingTargets!('move-site', {
          deviceIds: [OFF_1, OFF_2],
          knownRows: [],
          moveFacts: [{ id: OFF_1, siteId: 'site-9' }, { id: OFF_2, siteId: 'site-8' }],
        });
      });
      const modal = await screen.findByTestId('change-site-modal-stub');
      expect(modal.dataset.variant).toBe('bulk');
      expect(modal.dataset.ids).toBe([OFF_1, OFF_2].join(','));
      expect(modal.dataset.sites).toBe('site-9,site-8');
      expect(modal.dataset.orgs).toBe('org-9,org-9');

      // What the modal does on submit: the real request builder, fed the page's devices.
      fetchWithAuthBulkSiteOk();
      await act(async () => {
        await moveDevicesToSite({ siteId: 'site-target', devices: captured.change!.devices, errorFallback: 'x' });
      });
      const call = vi.mocked(fetchWithAuth).mock.calls.find(([url]) => url === '/devices/bulk/site')!;
      expect(JSON.parse(String((call[1] as RequestInit).body))).toEqual({
        siteId: 'site-target',
        devices: [{ id: OFF_1, expectedSiteId: 'site-9' }, { id: OFF_2, expectedSiteId: 'site-8' }],
      });
    });

    it('a known row keeps its own site; an unseen device takes the site from moveFacts', async () => {
      const known = summary(DEV_1, 'host-known', { orgId: 'org-9', siteId: 'site-old' });
      await mount([known]);
      await act(async () => {
        await listView.props!.onMatchingTargets!('move-site', {
          deviceIds: [DEV_1, OFF_1],
          knownRows: [known],
          moveFacts: [{ id: DEV_1, siteId: 'site-9' }, { id: OFF_1, siteId: 'site-8' }],
        });
      });
      const modal = await screen.findByTestId('change-site-modal-stub');
      expect(modal.dataset.ids).toBe([DEV_1, OFF_1].join(','));
      // The resolution's fact is the expected site (it is the current one at resolve time).
      expect(modal.dataset.sites).toBe('site-9,site-8');
      expect(modal.dataset.orgs).toBe('org-9,org-9');
    });

    it('under All organizations with no known row, the organization is told from the site the resolution gave', async () => {
      await mount();
      // The page's /orgs/sites read must have landed for the lookup.
      await waitFor(() => expect(urlsFetched().some((u) => u.startsWith('/orgs/sites'))).toBe(true));
      await settle();
      await act(async () => {
        await listView.props!.onMatchingTargets!('move-site', {
          deviceIds: [OFF_1, OFF_2],
          knownRows: [],
          moveFacts: [{ id: OFF_1, siteId: 'site-9' }, { id: OFF_2, siteId: 'site-8' }],
        });
      });
      const modal = await screen.findByTestId('change-site-modal-stub');
      expect(modal.dataset.orgs).toBe('org-9,org-9');
      expect(modal.dataset.sites).toBe('site-9,site-8');
    });

    it(`refuses a resolved set over ${BULK_SITE_MOVE_CAP} without opening the modal`, async () => {
      orgStore.set({ currentOrgId: 'org-9', allOrgs: false, organizations: [{ id: 'org-9', name: 'Org Nine' }] });
      await mount();
      const ids = Array.from({ length: BULK_SITE_MOVE_CAP + 1 }, (_, i) => `66666666-6666-4666-8666-${String(i).padStart(12, '0')}`);
      await act(async () => {
        await listView.props!.onMatchingTargets!('move-site', {
          deviceIds: ids,
          knownRows: [],
          moveFacts: ids.map((id) => ({ id, siteId: 'site-9' })),
        });
      });
      expect(screen.queryByTestId('change-site-modal-stub')).toBeNull();
      expect(showToast).toHaveBeenCalledWith({
        type: 'error',
        message: `Select at most ${BULK_SITE_MOVE_CAP} devices to move at once`,
      });
    });
  });
});

function fetchWithAuthBulkSiteOk() {
  const previous = vi.mocked(fetchWithAuth).getMockImplementation()!;
  vi.mocked(fetchWithAuth).mockImplementation(async (url: string, init?: RequestInit) => {
    if (url === '/devices/bulk/site') return jsonResponse({ results: [], summary: { moved: 0, total: 0 } });
    return previous(url, init);
  });
}

describe('DevicesPage (device_list_v2) — bulk move outcome toast', () => {
  async function openBulk() {
    const rows = await mount([row(), row(), row()]);
    await act(async () => { await handler('move-site')(rows); });
    await screen.findByTestId('change-site-modal-stub');
    return rows;
  }

  it('all moved → success', async () => {
    const rows = await openBulk();
    act(() => captured.change!.onBulkMoved({
      results: rows.map((d) => ({ id: d.id, outcome: 'moved' })), summary: { moved: 3, total: 3 },
    }, 'Lakeside'));
    expect(showToast).toHaveBeenCalledWith({ type: 'success', message: '3 devices are now at Lakeside' });
  });

  it('some moved → warning "Moved N of M" naming the failures with why each was not moved', async () => {
    const rows = await openBulk();
    act(() => captured.change!.onBulkMoved({
      results: [
        { id: rows[0]!.id, outcome: 'moved' },
        { id: rows[1]!.id, outcome: 'conflict', message: "The device's site changed since it was read" },
        { id: rows[2]!.id, outcome: 'forbidden', message: 'Access to this site denied' },
      ],
      summary: { moved: 1, total: 3 },
    }, 'Lakeside'));
    expect(showToast).toHaveBeenCalledWith({
      type: 'warning',
      message: `Moved 1 of 3 devices to Lakeside. Not moved: ${rows[1]!.hostname} (its site changed after the list loaded; the list has been refreshed, so try again); `
        + `${rows[2]!.hostname} (you do not have access to its site or to the target site)`,
    });
  });

  it('none moved → error, even though the HTTP status was 200', async () => {
    const rows = await openBulk();
    act(() => captured.change!.onBulkMoved({
      results: rows.map((d) => ({ id: d.id, outcome: 'not_found' })), summary: { moved: 0, total: 3 },
    }, 'Lakeside'));
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    expect(String(vi.mocked(showToast).mock.calls.at(-1)![0].message)).toContain('No devices were moved');
  });

  it('none moved → the error toast groups the devices by reason', async () => {
    const rows = await openBulk();
    act(() => captured.change!.onBulkMoved({
      results: [
        { id: rows[0]!.id, outcome: 'not_found' },
        { id: rows[1]!.id, outcome: 'error', message: 'Move failed' },
        { id: rows[2]!.id, outcome: 'not_found' },
      ],
      summary: { moved: 0, total: 3 },
    }, 'Lakeside'));
    expect(showToast).toHaveBeenCalledWith({
      type: 'error',
      message: `No devices were moved to Lakeside. Not moved: ${rows[0]!.hostname}, ${rows[2]!.hostname} (no longer found; it may have been deleted); `
        + `${rows[1]!.hostname} (an unexpected error occurred; try again)`,
    });
  });

  it('the bulk modal is wired to the session-expiry handler for a 401', async () => {
    await openBulk();
    expect(captured.change!.onUnauthorized).toBe(handleSessionExpired);
  });

  it('a saved bulk move makes the new list read again instead of the whole fleet', async () => {
    await openBulk();
    expect(screen.getByTestId('device-list-v2-stub').getAttribute('data-refresh-key')).toBe('0');
    await act(async () => { captured.change!.onSaved(); });
    await waitFor(() => expect(screen.getByTestId('device-list-v2-stub').getAttribute('data-refresh-key')).toBe('1'));
    expect(fetchAllDevices).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// orgScope — the new list is mounted only once the org context can scope it.
// ---------------------------------------------------------------------------
describe('DevicesPage (device_list_v2) — org-context race on first load after login (#4147)', () => {
  const UNRESOLVED = { currentOrgId: null, allOrgs: false, organizations: [], organizationsLoaded: false, error: null };

  it('mounts no list and reads nothing while the org context resolves, then mounts it with the selected org', async () => {
    orgStore.set(UNRESOLVED);
    setPreview();
    render(<DevicesPage />);
    await settle();
    expect(screen.queryByTestId('device-list-v2-stub')).toBeNull();
    expect(urlsFetched().filter((u) => u !== '/config')).toEqual([]);
    expect(listView.contexts).toEqual([]);

    act(() => orgStore.set({ currentOrgId: ORG_A.id, organizations: [ORG_A], organizationsLoaded: true }));

    const stub = await screen.findByTestId('device-list-v2-stub');
    expect(JSON.parse(stub.getAttribute('data-context')!)).toEqual({ scope: 'org', orgId: ORG_A.id });
    // Never an unscoped list in between.
    expect(listView.contexts.every((c) => c === JSON.stringify({ scope: 'org', orgId: ORG_A.id }))).toBe(true);
    await settle();
    expect(urlsFetched().filter((u) => u === '/orgs')).toHaveLength(1);
  });

  it('mounts once, scoped, when the org context is already resolved at mount (warm reload)', async () => {
    orgStore.set({ currentOrgId: ORG_A.id, allOrgs: false, organizations: [ORG_A] });
    await mount();
    await settle();
    expect(new Set(listView.contexts)).toEqual(new Set([JSON.stringify({ scope: 'org', orgId: ORG_A.id })]));
    expect(urlsFetched().filter((u) => u === '/orgs')).toHaveLength(1);
  });

  it('still mounts fleet-wide (scope all) when All-organizations is the explicit choice', async () => {
    orgStore.set({ currentOrgId: null, allOrgs: true, organizations: [ORG_A] });
    await mount();
    await settle();
    expect(new Set(listView.contexts)).toEqual(new Set([JSON.stringify({ scope: 'all' })]));
  });

  it('surfaces the org-load failure instead of quietly listing every org\'s devices', async () => {
    orgStore.set(UNRESOLVED);
    setPreview();
    render(<DevicesPage />);
    await settle();
    expect(screen.queryByTestId('device-list-v2-stub')).toBeNull();

    act(() => orgStore.set({ error: 'Failed to fetch organizations' }));
    expect(await screen.findByTestId('org-load-failed-state')).toBeInTheDocument();
    await settle();
    expect(screen.queryByTestId('device-list-v2-stub')).toBeNull();
    expect(urlsFetched().filter((u) => u !== '/config')).toEqual([]);
  });

  it('mounts the list scoped once the org context recovers after a failure', async () => {
    orgStore.set(UNRESOLVED);
    setPreview();
    render(<DevicesPage />);
    act(() => orgStore.set({ error: 'Failed to fetch organizations' }));
    expect(await screen.findByTestId('org-load-failed-state')).toBeInTheDocument();

    act(() => orgStore.set({ error: null, currentOrgId: ORG_A.id, organizations: [ORG_A], organizationsLoaded: true }));
    const stub = await screen.findByTestId('device-list-v2-stub');
    expect(JSON.parse(stub.getAttribute('data-context')!)).toEqual({ scope: 'org', orgId: ORG_A.id });
    expect(screen.queryByTestId('org-load-failed-state')).toBeNull();
  });

  it('a device event during the pre-resolution window reads nothing; once mounted the list hears events', async () => {
    orgStore.set(UNRESOLVED);
    setPreview();
    render(<DevicesPage />);
    await settle();
    act(() => emitDeviceEvent({ type: 'device.enrolled', payload: { deviceId: 'dev-1' } }));
    await settle();
    expect(screen.queryByTestId('device-list-v2-stub')).toBeNull();
    expect(urlsFetched().filter((u) => u !== '/config')).toEqual([]);
    expect(fetchAllDevices).not.toHaveBeenCalled();

    act(() => orgStore.set({ currentOrgId: ORG_A.id, organizations: [ORG_A], organizationsLoaded: true }));
    await screen.findByTestId('device-list-v2-stub');
    const heard: DeviceEvent[] = [];
    const unsubscribe = listView.props!.liveEvents!.subscribe((e) => heard.push(e));
    act(() => emitDeviceEvent({ type: 'device.enrolled', payload: { deviceId: 'dev-2' } }));
    expect(heard).toEqual([{ type: 'device.enrolled', payload: { deviceId: 'dev-2' } }]);
    unsubscribe();
    act(() => emitDeviceEvent({ type: 'device.enrolled', payload: { deviceId: 'dev-3' } }));
    expect(heard).toHaveLength(1);
    expect(fetchAllDevices).not.toHaveBeenCalled();
  });

  it('hands the new list the new org when the selection changes while mounted', async () => {
    orgStore.set({ currentOrgId: ORG_A.id, allOrgs: false, organizations: [ORG_A, ORG_B] });
    await mount();
    expect(JSON.parse(screen.getByTestId('device-list-v2-stub').getAttribute('data-context')!)).toEqual({ scope: 'org', orgId: ORG_A.id });

    act(() => orgStore.set({ currentOrgId: ORG_B.id }));
    await waitFor(() =>
      expect(JSON.parse(screen.getByTestId('device-list-v2-stub').getAttribute('data-context')!)).toEqual({ scope: 'org', orgId: ORG_B.id }),
    );
  });

  it('aborts the superseded support read when the org changes mid-flight, and reads again for the new org', async () => {
    orgStore.set({ currentOrgId: ORG_A.id, allOrgs: false, organizations: [ORG_A, ORG_B] });
    await mount();
    await settle();
    const orgCalls = () => vi.mocked(fetchWithAuth).mock.calls.filter(([url]) => url === '/orgs');
    expect(orgCalls()).toHaveLength(1);
    const first = (orgCalls()[0]![1] as RequestInit).signal!;
    expect(first.aborted).toBe(false);

    act(() => orgStore.set({ currentOrgId: ORG_B.id }));
    await settle();
    expect(first.aborted).toBe(true);
    expect(orgCalls()).toHaveLength(2);
    expect((orgCalls()[1]![1] as RequestInit).signal!.aborted).toBe(false);
  });

  it('mounts the list once the org list loads and this partner genuinely has zero orgs', async () => {
    orgStore.set(UNRESOLVED);
    setPreview();
    render(<DevicesPage />);
    await settle();
    expect(screen.queryByTestId('device-list-v2-stub')).toBeNull();

    act(() => orgStore.set({ organizations: [], organizationsLoaded: true }));
    const stub = await screen.findByTestId('device-list-v2-stub');
    expect(JSON.parse(stub.getAttribute('data-context')!)).toEqual({ scope: 'all' });
  });
});

// ---------------------------------------------------------------------------
// postCreateHandoff
// ---------------------------------------------------------------------------
describe('DevicesPage (device_list_v2) — post-create hand-off survives the refresh (#5265)', () => {
  it('keeps the network-asset modal mounted, with its hand-off panel, when the page refreshes the new list', async () => {
    await mount();
    fireEvent.click(screen.getByTestId('devices-page-add-menu-trigger'));
    fireEvent.click(screen.getByTestId('devices-page-add-menu-network-asset'));
    const createButton = await screen.findByTestId('fake-asset-create');
    expect(screen.getByTestId('device-list-v2-stub').getAttribute('data-refresh-key')).toBe('0');

    fireEvent.click(createButton);

    // The refresh is the list's own (a key bump), not a page-wide loading branch.
    await waitFor(() => expect(screen.getByTestId('device-list-v2-stub').getAttribute('data-refresh-key')).toBe('1'));
    expect(screen.getByTestId('asset-post-create')).toBeTruthy();
    // And the list was never swapped for a skeleton while the asset panel was open.
    expect(screen.getByTestId('device-list-v2-stub')).toBeInTheDocument();
    expect(fetchAllDevices).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// returnRefresh — by design the new list is NOT re-read on return to the tab.
// ---------------------------------------------------------------------------
describe('DevicesPage (device_list_v2) — returning to the tab (#9936 is off by design)', () => {
  let now = 0;
  let visibility: DocumentVisibilityState = 'visible';
  const setVisibility = (state: DocumentVisibilityState) => {
    visibility = state;
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
  };

  beforeEach(() => {
    now = 1_800_000_000_000;
    visibility = 'visible';
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
  });

  it('a stale tab becoming visible, or the window regaining focus, does not re-read the list or the support data', async () => {
    orgStore.set({ currentOrgId: ORG_A.id, allOrgs: false, organizations: [ORG_A] });
    await mount();
    await settle();
    const orgReads = urlsFetched().filter((u) => u === '/orgs').length;
    expect(screen.getByTestId('device-list-v2-stub').getAttribute('data-refresh-key')).toBe('0');

    setVisibility('hidden');
    now += 60_000;
    setVisibility('visible');
    act(() => { window.dispatchEvent(new Event('focus')); });
    await settle();

    expect(screen.getByTestId('device-list-v2-stub').getAttribute('data-refresh-key')).toBe('0');
    expect(urlsFetched().filter((u) => u === '/orgs')).toHaveLength(orgReads);
    expect(fetchAllDevices).not.toHaveBeenCalled();
  });

  it('the header Refresh remains the way to read it again', async () => {
    await mount();
    now += 60_000;
    fireEvent.click(screen.getByTestId('devices-page-refresh'));
    await waitFor(() => expect(screen.getByTestId('device-list-v2-stub').getAttribute('data-refresh-key')).toBe('1'));
  });
});

// ---------------------------------------------------------------------------
// scriptRunAs — the REAL ScriptPickerModal starts from the script's saved Run As.
// ---------------------------------------------------------------------------
describe('DevicesPage (device_list_v2) — Run Script starts from the saved Run As (#13076)', () => {
  async function runFromPicker(scriptName: string) {
    fireEvent.click(await screen.findByText(scriptName));
    fireEvent.click(await screen.findByTestId('confirm-fleet-action'));
    await waitFor(() => expect(vi.mocked(executeScript)).toHaveBeenCalledTimes(1));
    return vi.mocked(executeScript).mock.calls[0]!;
  }

  it.each([
    ['Whoami As User', 'user'],
    ['Whoami As System', 'system'],
  ])('row menu: submits %s as %s when Run as is untouched', async (name, expected) => {
    const rows = await mount([summary(DEV_1, 'host-alpha'), summary(DEV_2, 'host-beta')]);
    await act(async () => { await handler('run-script')([rows[0]!]); });
    const [, deviceIds, , runAs] = await runFromPicker(name);
    expect(deviceIds).toEqual([DEV_1]);
    expect(runAs).toBe(expected);
  });

  it.each([
    ['Whoami As User', 'user'],
    ['Whoami As System', 'system'],
  ])('grid card menu: submits %s as %s when Run as is untouched', async (name, expected) => {
    const rows = await mount([summary(DEV_1, 'host-alpha'), summary(DEV_2, 'host-beta')]);
    fireEvent.click(screen.getByRole('button', { name: 'Grid view' }));
    fireEvent.click(await screen.findByTestId(`card-run-script-${rows[1]!.id}`));
    const [, deviceIds, , runAs] = await runFromPicker(name);
    expect(deviceIds).toEqual([DEV_2]);
    expect(runAs).toBe(expected);
  });

  it.each([
    ['Whoami As User', 'user'],
    ['Whoami As System', 'system'],
  ])('bulk bar: submits %s as %s when Run as is untouched', async (name, expected) => {
    const rows = await mount([summary(DEV_1, 'host-alpha'), summary(DEV_2, 'host-beta')]);
    await act(async () => { await handler('run-script')(rows); });
    const [, deviceIds, , runAs] = await runFromPicker(name);
    expect([...(deviceIds as string[])].sort()).toEqual([DEV_1, DEV_2].sort());
    expect(runAs).toBe(expected);
  });

  it.each([
    ['Whoami As User', 'user'],
    ['Whoami As System', 'system'],
  ])('select all matching: submits %s as %s for every resolved device, including ones on pages never shown', async (name, expected) => {
    const known = summary(DEV_1, 'host-alpha');
    await mount([known]);
    await act(async () => {
      await listView.props!.onMatchingTargets!('run-script', { deviceIds: [DEV_1, OFF_1], knownRows: [known] });
    });
    const [, deviceIds, , runAs] = await runFromPicker(name);
    expect([...(deviceIds as string[])].sort()).toEqual([DEV_1, OFF_1].sort());
    expect(runAs).toBe(expected);
  });
});
