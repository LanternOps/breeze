import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEVICE_STATUSES,
  DEVICE_BULK_ACTIONS,
  DEVICE_PAGE_BULK_ACTION_IDS,
  DEVICE_STANDARD_BULK_ACTION_IDS,
  type DeviceListQuery,
  type PermissionAction,
  type PermissionResource,
} from '@breeze/shared';
import { i18n } from '../../../lib/i18n';
import type { DeviceRow } from '../../../lib/deviceList/types';
import type { ActionTargets, RowFacts } from '../../shared/list/types';
import {
  CONFIRM_REQUIRED_BULK_COMMANDS,
  DECOMMISSION_BLOCKED_BULK_ACTIONS,
  INTENTIONALLY_UNGATED_BULK_ACTIONS,
  REMOVED_ONLY_BULK_ACTIONS,
} from '../bulkActionGating';
import {
  DEVICE_ACTION_IDS,
  DEVICE_ACTION_ICONS,
  deviceMenuEntries,
  deviceLiveSessionReason,
  deviceMenuFacts,
  DEVICE_ACTION_PERMISSIONS,
  DEVICE_RECORD_ACTION_IDS,
  buildDeviceActions,
  deviceActionFor,
  deviceActionPermission,
  deviceListPermissions,
  deviceRowFacts,
  deviceSelectionBlock,
  gatingActionId,
  type DeviceAction,
  type DeviceActionHandler,
  type DeviceActionId,
} from './deviceActions';
import { takeSelection } from '../../../lib/selectionHandoff';

const nav = vi.hoisted(() => ({ navigateTo: vi.fn(async (_path: string) => 'spa' as const), showToast: vi.fn() }));
vi.mock('../../../lib/navigation', () => ({ navigateTo: nav.navigateTo }));
vi.mock('../../shared/Toast', () => ({ showToast: nav.showToast }));

const t = i18n.getFixedT('en', 'devices');

const BULK_IDS = DEVICE_STANDARD_BULK_ACTION_IDS;
const ROW_ONLY_IDS = ['connect', 'view', 'edit', 'start-chat', 'terminal', 'connect-with', 'edit-details'] as const;

function row(overrides: Partial<DeviceRow> = {}): DeviceRow {
  const cls = overrides.class ?? 'agent';
  const id = overrides.id ?? 'dev-1';
  return {
    rowId: `${cls}:${id}`,
    id,
    class: cls,
    orgId: 'org-1',
    orgName: 'Org one',
    siteId: 'site-1',
    siteName: 'Site one',
    agentId: cls === 'agent' ? 'agent-1' : null,
    hostname: 'host-1',
    displayName: null,
    status: 'online',
    os: 'windows',
    osVersion: null,
    osBuild: null,
    architecture: null,
    deviceRole: null,
    isHeadless: null,
    pendingReboot: null,
    cpuPercent: null,
    ramPercent: null,
    batteryStatus: null,
    cpuModel: null,
    cpuCores: null,
    ramTotalMb: null,
    diskTotalGb: null,
    serialNumber: null,
    productSku: null,
    hardwareModel: null,
    lastSeenAt: null,
    enrolledAt: null,
    agentVersion: '0.140.0',
    watchdogVersion: null,
    helperVersion: null,
    agentServerUrl: null,
    wanIp: null,
    lanIp: null,
    tags: [],
    lastUser: null,
    uptimeSeconds: null,
    desktopAccess: null,
    activeVpns: null,
    reliabilityScore: null,
    hardwareHealth: null,
    linkGroupId: null,
    linkGroupRole: null,
    ...overrides,
  };
}

const allowAll = () => true;

function handlersFor(ids: readonly DeviceActionId[]): Partial<Record<DeviceActionId, DeviceActionHandler>> {
  return Object.fromEntries(ids.map((id) => [id, vi.fn(async () => {})]));
}

function build(
  opts: {
    can?: (resource: PermissionResource, action: PermissionAction) => boolean;
    messagingEnabled?: boolean;
    handlers?: Partial<Record<DeviceActionId, DeviceActionHandler>>;
  } = {},
): DeviceAction[] {
  return buildDeviceActions({
    t,
    can: opts.can ?? allowAll,
    messagingEnabled: opts.messagingEnabled ?? true,
    handlers: opts.handlers ?? handlersFor(DEVICE_ACTION_IDS),
  });
}

function byId(actions: DeviceAction[]): Map<string, DeviceAction> {
  return new Map(actions.map((a) => [a.id, a]));
}

function action(id: DeviceActionId, actions = build()): DeviceAction {
  const found = byId(actions).get(id);
  if (!found) throw new Error(`action ${id} missing`);
  return found;
}

describe('device action registry', () => {
  it('never offers a page-only bulk action (patch scan and install), even given a handler', () => {
    const handlers = { ...handlersFor(DEVICE_ACTION_IDS) } as Record<string, DeviceActionHandler>;
    for (const id of DEVICE_PAGE_BULK_ACTION_IDS) handlers[id] = vi.fn(async () => {});
    const ids = build({ handlers }).map((a) => a.id);
    for (const id of DEVICE_PAGE_BULK_ACTION_IDS) {
      expect(ids, id).not.toContain(id);
      expect(DEVICE_ACTION_IDS as readonly string[], id).not.toContain(id);
    }
  });

  it('has one action per bulk action id plus each individual action', () => {
    const ids = build().map((a) => a.id).sort();
    expect(ids).toEqual([...BULK_IDS, ...ROW_ONLY_IDS].sort());
    expect([...DEVICE_ACTION_IDS].sort()).toEqual(ids);
  });

  it('takes its target limits from DEVICE_BULK_ACTIONS', () => {
    const actions = byId(build());
    for (const id of BULK_IDS) {
      const limits = DEVICE_BULK_ACTIONS[id];
      const a = actions.get(id)!;
      expect({ id, min: a.minTargets, max: a.maxTargets, sameOrg: a.sameOrg ?? false, matching: a.matching })
        .toEqual({ id, min: limits.minTargets, max: limits.maxTargets, sameOrg: limits.sameOrg ?? false, matching: limits.matching });
    }
  });

  it('limits row-only actions to one target and never offers them on "all matching"', () => {
    for (const id of ROW_ONLY_IDS) {
      const a = action(id);
      expect(a.surfaces).toEqual(id === 'start-chat' || id === 'edit-details' ? ['row', 'record'] : ['row']);
      expect(a.maxTargets).toBe(1);
      expect(a.matching).toBe(false);
    }
  });

  it('asks for a destructive confirm exactly for the confirm-required commands but Wake and End maintenance, decommission and permanent delete', () => {
    const destructive = build()
      .filter((a) => a.confirm === 'destructive')
      .map((a) => a.id)
      .sort();
    const expected = [
      ...[...CONFIRM_REQUIRED_BULK_COMMANDS].filter((id) => id !== 'wake' && id !== 'maintenance-off').map((id) => id.replace(/_/g, '-')),
      'decommission',
      'permanent-delete',
    ].sort();
    expect(destructive).toEqual(expected);
    for (const a of build()) {
      if (a.confirm !== 'destructive') expect(a.confirm).toBe('none');
    }
  });

  it('every bulk action is offered on the bulk surface and labelled', () => {
    for (const id of BULK_IDS) {
      const a = action(id);
      expect(a.surfaces).toContain('bulk');
      expect(a.label).toBeTruthy();
      expect(a.label).not.toContain('deviceListV2');
      expect(a.appliesToFacts).toBeTypeOf('function');
    }
    for (const id of ROW_ONLY_IDS) expect(action(id).label).not.toContain('deviceListV2');
    expect(t('deviceListV2.actions.reasons.manualOnly')).not.toContain('deviceListV2');
    expect(t('deviceListV2.actions.reasons.removedOnly')).not.toContain('deviceListV2');
  });

  it('binds every bulk action to exactly one gating set of bulkActionGating, except the manual-only delete', () => {
    for (const id of BULK_IDS) {
      const gid = gatingActionId(id);
      const memberships = [
        DECOMMISSION_BLOCKED_BULK_ACTIONS.has(gid),
        INTENTIONALLY_UNGATED_BULK_ACTIONS.has(gid),
        REMOVED_ONLY_BULK_ACTIONS.has(gid),
      ].filter(Boolean).length;
      expect({ id, memberships }).toEqual({ id, memberships: id === 'delete-manual' ? 0 : 1 });
    }
  });

  it('agrees with the server limits on which statuses each action skips', () => {
    // Disable maintenance skips by its own rule, not by the removed-device gating
    // sets; its limits are asserted in the shared package and on the row verdicts
    // below, as is Wake's skip of online devices (#14307).
    for (const id of BULK_IDS.filter((x) => x !== 'maintenance-off')) {
      const gid = gatingActionId(id);
      const skips = DEVICE_BULK_ACTIONS[id].excludeStatuses;
      expect({ id, skipsRemoved: skips.includes('decommissioned') })
        .toEqual({ id, skipsRemoved: DECOMMISSION_BLOCKED_BULK_ACTIONS.has(gid) });
      expect({ id, removedOnly: skips.includes('online') && !skips.includes('decommissioned') })
        .toEqual({ id, removedOnly: REMOVED_ONLY_BULK_ACTIONS.has(gid) });
    }
  });
});

describe('appliesTo', () => {
  it('agrees with the server limits on which statuses Wake and Disable maintenance skip (#14307)', () => {
    expect(DEVICE_BULK_ACTIONS['maintenance-off'].inMaintenance).toBe(true);
    for (const status of DEVICE_STATUSES) {
      expect({ status, wake: action('wake').appliesTo(row({ status })) === true })
        .toEqual({ status, wake: !DEVICE_BULK_ACTIONS.wake.excludeStatuses.includes(status) });
      // `inMaintenance`: without a lease, only the maintenance status itself.
      expect({ status, off: action('maintenance-off').appliesTo(row({ status })) === true }).toEqual({ status, off: status === 'maintenance' });
    }
  });

  const agentOnly = t('deviceList.agentOnlyBulkAction');

  it('limits agent actions to agent rows, with the agent-only reason', () => {
    for (const id of BULK_IDS.filter((x) => x !== 'delete-manual')) {
      const a = action(id);
      const okRow = row({
        status: id === 'restore' || id === 'permanent-delete' ? 'decommissioned' : id === 'maintenance-off' ? 'maintenance' : id === 'wake' ? 'offline' : 'online',
      });
      expect({ id, ok: a.appliesTo(okRow) }).toEqual({ id, ok: true });
      expect({ id, network: a.appliesTo(row({ class: 'network' })) }).toEqual({ id, network: { reason: agentOnly } });
      expect({ id, manual: a.appliesTo(row({ class: 'manual' })) }).toEqual({ id, manual: { reason: agentOnly } });
    }
  });

  it('limits delete-manual to manual assets', () => {
    const a = action('delete-manual');
    expect(a.appliesTo(row({ class: 'manual' }))).toBe(true);
    expect(a.appliesTo(row())).toEqual({ reason: t('deviceListV2.actions.reasons.manualOnly') });
  });

  it('skips removed devices for queued commands and decommission, with the decommissioned reason', () => {
    const removed = row({ status: 'decommissioned' });
    const reason = { reason: t('deviceActions.unavailable.decommissioned') };
    for (const id of ['reboot', 'reboot-safe-mode', 'shutdown', 'lock', 'send-message', 'run-script', 'decommission'] as const) {
      expect({ id, r: action(id).appliesTo(removed) }).toEqual({ id, r: reason });
    }
  });

  it('keeps offline devices eligible for queued commands', () => {
    for (const id of ['reboot', 'run-script', 'wake', 'decommission'] as const) {
      expect({ id, r: action(id).appliesTo(row({ status: 'offline' })) }).toEqual({ id, r: true });
    }
  });

  it('offers restore and permanent delete only for removed devices', () => {
    for (const id of ['restore', 'permanent-delete'] as const) {
      expect(action(id).appliesTo(row({ status: 'decommissioned' }))).toBe(true);
      expect(action(id).appliesTo(row({ status: 'offline' }))).toEqual({
        reason: t('deviceListV2.actions.reasons.removedOnly'),
      });
    }
  });

  it('leaves ungated actions available for removed agents', () => {
    for (const id of ['move-site', 'add-to-group', 'remove-from-group', 'compare'] as const) {
      expect({ id, r: action(id).appliesTo(row({ status: 'decommissioned' })) }).toEqual({ id, r: true });
    }
  });

  it('gates ticked rows whose page is gone through the same rule (appliesToFacts)', () => {
    for (const a of build()) {
      for (const r of [
        row(),
        row({ status: 'decommissioned' }),
        row({ status: 'offline' }),
        row({ class: 'network' }),
        row({ class: 'manual' }),
      ]) {
        if (!a.appliesToFacts) continue;
        expect({ id: a.id, facts: a.appliesToFacts(deviceRowFacts(r)) }).toEqual({ id: a.id, facts: a.appliesTo(r) });
      }
    }
  });

  it('Connect needs an online agent', () => {
    const connect = action('connect');
    expect(connect.appliesTo(row())).toBe(true);
    expect(connect.appliesTo(row({ status: 'offline' }))).toEqual({ reason: t('deviceActions.unavailable.offline') });

    for (const status of ['maintenance', 'decommissioned', 'quarantined', 'updating', 'pending'] as const) {
      expect({ status, r: connect.appliesTo(row({ status })) }).toEqual({ status, r: { reason: t(`deviceActions.unavailable.${status}`) } });
    }
  });
});

describe('row menus', () => {
  it('places Start chat after Run script in the row menu', () => {
    const ids = build().filter(a => a.surfaces.includes('row')).map(a => a.id);
    expect(ids.indexOf('start-chat')).toBe(ids.indexOf('run-script') + 1);
  });

  it('lists Remote Terminal first, Edit details after Start chat, and the removals last (#14030)', () => {
    const ids = build()
      .filter(a => a.surfaces.includes('row') && !a.primary && a.visibleFor?.(row()) !== false)
      .map(a => a.id);
    expect(ids.slice(0, 5)).toEqual(['terminal', 'connect-with', 'run-script', 'start-chat', 'edit-details']);
    expect(ids[ids.length - 1]).toBe('decommission');
  });

  it('offers Start chat only on active agent rows with a handler', () => {
    const chat = action('start-chat');
    expect(chat.surfaces).toEqual(['row', 'record']);
    expect(chat.visibleFor?.(row())).toBe(true);
    expect(chat.visibleFor?.(row({ status: 'offline' }))).toBe(true);
    expect(chat.visibleFor?.(row({ status: 'decommissioned' }))).toBe(false);
    expect(chat.visibleFor?.(row({ status: 'quarantined' }))).toBe(false);
    expect(chat.visibleFor?.(row({ class: 'manual' }))).toBe(false);
    expect(chat.visibleFor?.(row({ class: 'network' }))).toBe(false);
    expect(byId(build({ handlers: {} })).has(chat.id)).toBe(false);
    expect(build().filter(a => a.surfaces.includes('bulk')).map(a => a.id)).not.toContain(chat.id);
  });

  it('has exactly one primary inline action per row class: Connect, View, Edit', () => {
    const actions = build();
    const primaryFor = (r: DeviceRow) =>
      actions.filter((a) => a.primary && a.surfaces.includes('row') && (a.visibleFor?.(r) ?? true)).map((a) => a.id);
    expect(primaryFor(row())).toEqual(['connect']);
    expect(primaryFor(row({ class: 'network' }))).toEqual(['view']);
    expect(primaryFor(row({ class: 'manual' }))).toEqual(['edit']);
  });

  it('shows a network row only View, and a manual row only Edit and Delete', () => {
    const actions = build();
    const rowMenu = (r: DeviceRow) =>
      actions.filter((a) => a.surfaces.includes('row') && (a.visibleFor?.(r) ?? true)).map((a) => a.id).sort();
    expect(rowMenu(row({ class: 'network' }))).toEqual(['view']);
    expect(rowMenu(row({ class: 'manual' }))).toEqual(['delete-manual', 'edit']);
  });

  it('shows the maintenance toggle, removal and restore on an agent row by its status', () => {
    const actions = build();
    const rowMenu = (r: DeviceRow) =>
      actions.filter((a) => a.surfaces.includes('row') && (a.visibleFor?.(r) ?? true)).map((a) => a.id);
    expect(rowMenu(row())).toEqual(expect.arrayContaining(['connect', 'run-script', 'reboot', 'move-site', 'maintenance-on']));
    expect(rowMenu(row())).not.toEqual(expect.arrayContaining(['maintenance-off']));
    expect(rowMenu(row())).not.toContain('restore');
    expect(rowMenu(row())).toContain('decommission');
    expect(rowMenu(row({ status: 'maintenance' }))).toContain('maintenance-off');
    expect(rowMenu(row({ status: 'maintenance' }))).not.toContain('maintenance-on');
    // Offline: Wake, and no Shut down, which would wait and turn the device off as it returns.
    expect(rowMenu(row({ status: 'offline' }))).toContain('wake');
    expect(rowMenu(row({ status: 'offline' }))).not.toContain('shutdown');
    expect(rowMenu(row())).not.toContain('wake');
    expect(rowMenu(row())).toEqual(expect.arrayContaining(['shutdown', 'lock', 'send-message', 'deploy-software', 'add-to-group']));
    const removed = rowMenu(row({ status: 'decommissioned' }));
    expect(removed).toEqual(expect.arrayContaining(['restore', 'permanent-delete']));
    expect(removed).not.toContain('decommission');
    expect(removed).not.toContain('maintenance-on');
  });

  it.each([
    ['a Mac', { os: 'macos', agentVersion: '0.140.0' }, 'macOS'],
    ['an old agent', { os: 'windows', agentVersion: '0.1.0' }, 'agent'],
  ])('%s cannot be locked: its row says why, the bulk bar still takes it and skips it with the reason', (_name, device, reason) => {
    expect(action('lock').appliesTo(row(device))).toEqual({ reason: expect.stringContaining(reason) });
    expect(action('lock').appliesToFacts!(deviceRowFacts(row(device)))).toBe(true);
    expect(action('lock').appliesTo(row({ os: 'windows', agentVersion: '0.140.0' }))).toBe(true);
  });

  it('does not hide bulk eligibility behind visibleFor', () => {
    // visibleFor is for row menus only; the bulk bar counts through appliesTo.
    expect(action('maintenance-on').appliesTo(row({ status: 'maintenance' }))).toBe(true);
    expect(action('wake').appliesTo(row({ status: 'offline' }))).toBe(true);
  });
});

describe('permissions', () => {
  const PERMISSION_CASES: Array<[DeviceActionId, string]> = [
    ['compare', 'devices:read'],
    ['reboot', 'devices:execute'],
    ['reboot-safe-mode', 'devices:execute'],
    ['shutdown', 'devices:execute'],
    ['lock', 'devices:execute'],
    ['terminal', 'remote:access'],
    ['edit-details', 'devices:write'],
    ['start-chat', 'endpoint_messages:send'],
    ['send-message', 'endpoint_messages:send'],
    ['run-script', 'scripts:execute'],
    ['deploy-software', 'devices:execute'],
    ['maintenance-on', 'devices:write'],
    ['maintenance-off', 'devices:write'],
    ['move-site', 'devices:write'],
    ['add-to-group', 'devices:write'],
    ['remove-from-group', 'devices:write'],
    ['wake', 'devices:execute'],
    ['link-multiboot', 'devices:write'],
    ['link-vm-host', 'devices:write'],
    ['decommission', 'devices:delete'],
    ['delete-manual', 'devices:delete'],
    ['restore', 'devices:delete'],
    ['permanent-delete', 'devices:delete'],
    ['connect', 'remote:access'],
    ['connect-with', 'remote:access'],
    ['view', 'devices:read'],
    ['edit', 'devices:write'],
  ];

  it('names a permission for every action', () => {
    expect(PERMISSION_CASES.map(([id]) => id).sort()).toEqual([...DEVICE_ACTION_IDS].sort());
    for (const [id, permission] of PERMISSION_CASES) {
      expect({ id, permission: deviceActionPermission(id) }).toEqual({ id, permission });
      expect({ id, permission: action(id).permission }).toEqual({ id, permission });
    }
  });

  it.each(PERMISSION_CASES)('leaves %s out without %s and offers it with it', (id, permission) => {
    const [resource, act] = permission.split(':');
    const without = build({ can: (r, a) => !(r === resource && a === act) });
    expect(without.map((a) => a.id)).not.toContain(id);
    const only = build({ can: (r, a) => r === resource && a === act });
    expect(only.map((a) => a.id)).toContain(id);
  });

  it('offers nothing to a user with no permissions', () => {
    expect(build({ can: () => false })).toEqual([]);
  });

  it('leaves Send message out when the build does not enable messaging', () => {
    expect(build({ messagingEnabled: false }).map((a) => a.id)).not.toContain('send-message');
    expect(build({ messagingEnabled: true }).map((a) => a.id)).toContain('send-message');
  });

  it('builds the list context permission set through the wildcard-aware check', () => {
    const set = deviceListPermissions((r, a) => r === 'devices' && (a === 'read' || a === 'write'));
    expect([...set].sort()).toEqual(['devices:read', 'devices:write']);
    expect(deviceListPermissions(() => true).size).toBe(new Set(Object.values(DEVICE_ACTION_PERMISSIONS).map((p) => `${p.resource}:${p.action}`)).size);
  });
});

describe('run', () => {
  it('calls the handler the page passes in with the targets', async () => {
    const handlers = handlersFor(DEVICE_ACTION_IDS);
    const actions = build({ handlers });
    const targets: ActionTargets<DeviceListQuery> = { mode: 'ids', ids: ['dev-1'], facts: [deviceRowFacts(row())] };
    await action('reboot', actions).run(targets);
    expect(handlers.reboot).toHaveBeenCalledWith(targets);
    expect(handlers['run-script']).not.toHaveBeenCalled();
  });

  it('leaves out an action the page has no handler for', () => {
    const actions = build({ handlers: handlersFor(['reboot', 'connect']) });
    expect(actions.map((a) => a.id).sort()).toEqual(['connect', 'reboot']);
  });
});

describe('deploy-software hand-off', () => {
  const QUERY: DeviceListQuery = {
    scope: { orgIds: ['org-1'] },
    class: 'all',
    filter: { operator: 'AND', conditions: [{ field: 'software.installed', operator: 'contains', value: 'chrome' }] },
    page: 2,
    pageSize: 50,
  };

  beforeEach(() => {
    window.sessionStorage.clear();
    nav.navigateTo.mockClear();
    nav.showToast.mockClear();
  });

  const nonceOf = (path: string): string => {
    const match = /^\/software#deploy=@([0-9a-f]{32})$/.exec(path);
    if (!match) throw new Error(`not a hand-off path: ${path}`);
    return match[1]!;
  };

  it('writes the ticked agents under a nonce and opens the deploy wizard on #deploy=@<nonce>, never calling the page handler', async () => {
    const handlers = handlersFor(DEVICE_ACTION_IDS);
    const deploy = action('deploy-software', build({ handlers }));
    const agents = Array.from({ length: 3 }, (_, i) => row({ id: `dev-${i}` }));
    const network = row({ id: 'net-1', class: 'network' });
    const removed = row({ id: 'gone', status: 'decommissioned' });
    const rows = [...agents, network, removed];
    await deploy.run({ mode: 'ids', ids: rows.map((r) => r.rowId), facts: rows.map(deviceRowFacts) });

    expect(handlers['deploy-software']).not.toHaveBeenCalled();
    expect(nav.navigateTo).toHaveBeenCalledTimes(1);
    const nonce = nonceOf(nav.navigateTo.mock.calls[0]![0] as string);
    // Device ids, not row ids; a network asset and a removed device are no deploy targets.
    expect(takeSelection(nonce)).toEqual({ mode: 'ids', ids: ['dev-0', 'dev-1', 'dev-2'] });
  });

  it('says nothing applies and stays put when no ticked row is an agent', async () => {
    const rows = [row({ id: 'net-1', class: 'network' })];
    await action('deploy-software').run({ mode: 'ids', ids: rows.map((r) => r.rowId), facts: rows.map(deviceRowFacts) });
    expect(nav.navigateTo).not.toHaveBeenCalled();
    expect(nav.showToast).toHaveBeenCalledWith({
      type: 'error',
      message: i18n.t('common:list.bulk.noneEligible', { action: t('deviceListV2.actions.deploySoftware') }),
    });
  });

  it('carries 600 ticked agents as 600', async () => {
    const rows = Array.from({ length: 600 }, (_, i) => row({ id: `dev-${i}` }));
    await action('deploy-software').run({ mode: 'ids', ids: rows.map((r) => r.rowId), facts: rows.map(deviceRowFacts) });
    const taken = takeSelection(nonceOf(nav.navigateTo.mock.calls[0]![0] as string));
    expect(taken?.mode === 'ids' ? taken.ids.length : -1).toBe(600);
  });

  it('carries an "all matching" selection as its captured query and exclusions, for the wizard to resolve', async () => {
    await action('deploy-software').run({ mode: 'matching', query: QUERY, excluded: ['agent:dev-9'] });
    const taken = takeSelection<DeviceListQuery>(nonceOf(nav.navigateTo.mock.calls[0]![0] as string));
    expect(taken).toEqual({ mode: 'matching', query: QUERY, excluded: ['agent:dev-9'] });
  });

  it('falls back to the ids in the hash when the browser refuses storage and the selection fits an old link', async () => {
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('quota', 'QuotaExceededError');
    });
    try {
      const rows = [row({ id: 'dev-a' }), row({ id: 'dev-b' })];
      await action('deploy-software').run({ mode: 'ids', ids: rows.map((r) => r.rowId), facts: rows.map(deviceRowFacts) });
      expect(nav.navigateTo).toHaveBeenCalledWith('/software#deploy=dev-a,dev-b');
    } finally {
      spy.mockRestore();
    }
  });

  it('says so and stays put when storage is refused for a selection an old link cannot carry', async () => {
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('quota', 'QuotaExceededError');
    });
    try {
      await action('deploy-software').run({ mode: 'matching', query: QUERY, excluded: [] });
      const rows = Array.from({ length: 201 }, (_, i) => row({ id: `dev-${i}` }));
      await action('deploy-software').run({ mode: 'ids', ids: rows.map((r) => r.rowId), facts: rows.map(deviceRowFacts) });
      expect(nav.navigateTo).not.toHaveBeenCalled();
      expect(nav.showToast).toHaveBeenCalledTimes(2);
      expect(nav.showToast).toHaveBeenCalledWith({ type: 'error', message: t('deviceListV2.deploy.handoffFailed') });
    } finally {
      spy.mockRestore();
    }
  });
});

describe('deviceActionFor', () => {
  it('is the registry action this user is offered, or null without its permission', () => {
    const deploy = deviceActionFor('deploy-software', { t, can: allowAll });
    expect(deploy?.label).toBe(action('deploy-software').label);
    expect(deploy?.maxTargets).toBe(DEVICE_BULK_ACTIONS['deploy-software'].maxTargets);
    expect(deviceActionFor('deploy-software', { t, can: () => false })).toBeNull();
  });
});

describe('individual menus', () => {
  it('provides icons and applies the same live session gate to legacy devices', () => {
    expect(Object.keys(DEVICE_ACTION_ICONS).sort()).toEqual([...DEVICE_ACTION_IDS].sort());
    const facts = deviceMenuFacts({ status: 'offline', orgId: 'org', siteId: 'site' });
    expect(facts).toMatchObject({ class: 'agent', decommissioned: false });
    const actions = buildDeviceActions({ t, can: allowAll, handlers: handlersFor(DEVICE_ACTION_IDS), messagingEnabled: true });
    const menu = deviceMenuEntries(actions, facts, 'row');
    expect(menu[0]).toMatchObject({ id: 'terminal', icon: DEVICE_ACTION_ICONS.terminal,
      disabledReason: deviceLiveSessionReason('offline', t) });
    expect(menu.at(-1)).toMatchObject({ id: 'decommission', group: 'removal', tone: 'destructive' });
    expect(menu.map(a => a.id)).toEqual([
      'terminal', 'connect-with', 'run-script', 'start-chat', 'reboot', 'wake', 'lock', 'send-message', 'deploy-software',
      'edit-details', 'move-site', 'add-to-group', 'maintenance-on', 'decommission',
    ]);
    // The server knows that nothing can wake it.
    expect(deviceMenuEntries(actions, { ...facts, wakeAvailability: { show: false } }, 'row').map(a => a.id)).not.toContain('wake');
  });
});

describe('record surface', () => {
  it('offers no Start chat for a quarantined device, on the row menu or the record page (#14316)', () => {
    const actions = buildDeviceActions({ t, can: allowAll, handlers: handlersFor(DEVICE_ACTION_IDS), messagingEnabled: true });
    const facts = deviceMenuFacts({ status: 'quarantined', orgId: 'org', siteId: 'site' });
    for (const surface of ['row', 'record'] as const) {
      expect({ surface, ids: deviceMenuEntries(actions, facts, surface).map(a => a.id) })
        .toEqual({ surface, ids: expect.not.arrayContaining(['start-chat']) });
      expect(deviceMenuEntries(actions, { ...facts, status: 'online' }, surface).map(a => a.id)).toContain('start-chat');
    }
  });

  it('offers exactly the actions the device record page reads on the record surface', () => {
    const onRecord = build().filter((a) => a.surfaces.includes('record')).map((a) => a.id).sort();
    expect(onRecord).toEqual([...DEVICE_RECORD_ACTION_IDS].sort());
  });
});

describe('deviceRowFacts', () => {
  it('captures class, status, organization, site and removal', () => {
    const facts: RowFacts = deviceRowFacts(row({ status: 'decommissioned', orgId: 'org-9', siteId: null }));
    expect(facts).toEqual({ class: 'agent', status: 'decommissioned', maintenanceUntil: null, orgId: 'org-9', siteId: null, decommissioned: true });
    expect(deviceRowFacts(row()).decommissioned).toBe(false);
  });
});

describe('deviceSelectionBlock', () => {
  const facts = (overrides: Partial<DeviceRow>[]) => overrides.map((o) => deviceRowFacts(row(o)));

  it('is null for an eligible selection inside the limits', () => {
    expect(deviceSelectionBlock(action('reboot'), facts([{}, { id: 'dev-2' }]))).toBeNull();
  });

  it('reports a selection with nothing eligible', () => {
    expect(deviceSelectionBlock(action('reboot'), facts([{ class: 'network' }]))).toBe('noneEligible');
    expect(deviceSelectionBlock(action('reboot'), [])).toBe('noneEligible');
  });

  it('counts only eligible rows against the cap', () => {
    const many = Array.from({ length: 600 }, (_, i) => ({ id: `d${i}`, class: i < 150 ? ('network' as const) : ('agent' as const) }));
    expect(deviceSelectionBlock(action('run-script'), facts(many))).toBeNull(); // 450 eligible of 600
    const over = Array.from({ length: 501 }, (_, i) => ({ id: `d${i}` }));
    expect(deviceSelectionBlock(action('run-script'), facts(over))).toBe('overCap');
  });

  it('blocks a site move or group change across organizations before the cap', () => {
    const mixed = facts([{ orgId: 'org-1' }, { id: 'dev-2', orgId: 'org-2' }]);
    expect(deviceSelectionBlock(action('move-site'), mixed)).toBe('mixedOrg');
    expect(deviceSelectionBlock(action('add-to-group'), mixed)).toBe('mixedOrg');
    expect(deviceSelectionBlock(action('remove-from-group'), mixed)).toBe('mixedOrg');
    expect(deviceSelectionBlock(action('reboot'), mixed)).toBeNull();
    const overMixed = Array.from({ length: 101 }, (_, i) => ({ id: `d${i}`, orgId: i === 0 ? 'org-2' : 'org-1' }));
    expect(deviceSelectionBlock(action('move-site'), facts(overMixed))).toBe('mixedOrg');
    const over = Array.from({ length: 101 }, (_, i) => ({ id: `d${i}` }));
    expect(deviceSelectionBlock(action('move-site'), facts(over))).toBe('overCap');
  });

  it('ignores ineligible rows when checking one organization', () => {
    // A network row from another org is skipped, not a mixed-org block.
    const sel = facts([{ orgId: 'org-1' }, { id: 'n1', class: 'network', orgId: 'org-2' }]);
    expect(deviceSelectionBlock(action('move-site'), sel)).toBeNull();
  });

  it('accepts exactly the cap and exactly the minimum', () => {
    const atCap = Array.from({ length: 500 }, (_, i) => ({ id: `d${i}` }));
    expect(deviceSelectionBlock(action('run-script'), facts(atCap))).toBeNull();
    const atMoveCap = Array.from({ length: 100 }, (_, i) => ({ id: `d${i}` }));
    expect(deviceSelectionBlock(action('move-site'), facts(atMoveCap))).toBeNull();
    expect(deviceSelectionBlock(action('link-multiboot'), facts([{}, { id: '2' }]))).toBeNull();
    expect(deviceSelectionBlock(action('compare'), facts(Array.from({ length: 4 }, (_, i) => ({ id: `d${i}` }))))).toBeNull();
  });

  it('needs two to four agents for compare and two to ten for the link actions', () => {
    expect(deviceSelectionBlock(action('compare'), facts([{}]))).toBe('belowMin');
    expect(deviceSelectionBlock(action('compare'), facts([{}, { id: '2' }]))).toBeNull();
    expect(deviceSelectionBlock(action('compare'), facts(Array.from({ length: 5 }, (_, i) => ({ id: `d${i}` }))))).toBe('overCap');
    expect(deviceSelectionBlock(action('link-vm-host'), facts([{}]))).toBe('belowMin');
    expect(deviceSelectionBlock(action('link-multiboot'), facts(Array.from({ length: 11 }, (_, i) => ({ id: `d${i}` }))))).toBe('overCap');
  });
});

describe('bulk bar placement', () => {
  const bulkIds = () => build().filter((a) => a.surfaces.includes('bulk')).map((a) => a.id);

  it('puts Run script, Add to group and Move to site inline (the first three)', () => {
    expect(bulkIds().slice(0, 3)).toEqual(['run-script', 'add-to-group', 'move-site']);
  });

  it('keeps power actions out of the inline slots and groups destructive ones last', () => {
    const actions = build().filter((a) => a.surfaces.includes('bulk'));
    const ids = actions.map((a) => a.id);
    for (const id of ['reboot', 'reboot-safe-mode', 'shutdown', 'wake', 'lock', 'maintenance-on', 'maintenance-off', 'decommission'] as const) {
      expect(ids.indexOf(id)).toBeGreaterThanOrEqual(3);
    }
    const firstDestructive = actions.findIndex((a) => a.confirm === 'destructive');
    expect(actions.slice(firstDestructive).every((a) => a.confirm === 'destructive')).toBe(true);
    expect(ids.indexOf('decommission')).toBeGreaterThan(ids.indexOf('wake'));
  });

  it.each(['wake', 'maintenance-off'] as const)('does not draw %s as a destructive action: nothing is lost by it', (id) => {
    const a = byId(build());
    expect(a.get(id)?.confirm).toBe('none');
    // DevicesPage still asks before it does it to a selection.
    expect(CONFIRM_REQUIRED_BULK_COMMANDS.has(id)).toBe(true);
  });

  it('keeps every confirm dialog', () => {
    const a = byId(build());
    for (const id of ['reboot', 'reboot-safe-mode', 'shutdown', 'lock', 'decommission', 'permanent-delete'] as const) {
      expect(a.get(id)?.confirm).toBe('destructive');
    }
  });
});

describe('status skips for Wake and Disable maintenance', () => {
  it('counts an online device as skipped for Wake', () => {
    const wake = action('wake');
    expect(wake.appliesTo(row({ status: 'online' }))).toEqual({ reason: t('deviceListV2.actions.reasons.alreadyOnline') });
    expect(wake.appliesToFacts?.(deviceRowFacts(row({ status: 'online' })))).toEqual({
      reason: t('deviceListV2.actions.reasons.alreadyOnline'),
    });
    expect(wake.appliesTo(row({ status: 'offline' }))).toBe(true);
  });

  it('counts a removed device as skipped for Wake, Start maintenance and Deploy software, with the reason', () => {
    for (const id of ['wake', 'maintenance-on', 'deploy-software'] as const) {
      expect(action(id).appliesTo(row({ status: 'decommissioned' })), id).toEqual({ reason: t('deviceActions.unavailable.decommissioned') });
      expect(action(id).appliesTo(row({ status: 'offline' })), id).toBe(true);
    }
  });

  it('counts a device outside maintenance as skipped for Disable maintenance', () => {
    const off = action('maintenance-off');
    for (const status of ['online', 'offline'] as const) {
      expect(off.appliesTo(row({ status }))).toEqual({ reason: t('deviceListV2.actions.reasons.notInMaintenance') });
    }
    expect(off.appliesTo(row({ status: 'maintenance' }))).toBe(true);
  });
});

describe('a device whose maintenance lease runs, while heartbeats report it online', () => {
  const running = () => new Date(Date.now() + 3_600_000).toISOString();
  const ended = () => new Date(Date.now() - 1000).toISOString();
  const rowMenu = (r: DeviceRow) =>
    build().filter((a) => a.surfaces.includes('row') && (a.visibleFor?.(r) ?? true)).map((a) => a.id);

  it('a device in maintenance that is connected has Shut down and no Wake; one that is not has Wake and no Shut down', () => {
    const connected = row({ status: 'maintenance', lastSeenAt: new Date().toISOString() });
    expect(rowMenu(connected)).toContain('shutdown');
    expect(rowMenu(connected)).not.toContain('wake');
    const silent = row({ status: 'maintenance', lastSeenAt: new Date(Date.now() - 3_600_000).toISOString() });
    expect(rowMenu(silent)).toContain('wake');
    expect(rowMenu(silent)).not.toContain('shutdown');
  });

  it.each([
    ['online', { status: 'online' }, undefined],
    ['offline', { status: 'offline' }, 'Run script when online'],
    ['connected, in maintenance', { status: 'maintenance', lastSeenAt: new Date().toISOString() }, undefined],
    ['silent, in maintenance', { status: 'maintenance', lastSeenAt: null }, 'Run script when online'],
  ] as const)('the row says when a script runs on a device that is %s', (_state, over, expected) => {
    const r = row(over as Partial<DeviceRow>);
    const action = build().find((a) => a.id === 'run-script')!;
    const label = action.rowLabel?.(r) ?? action.label;
    expect(label).toBe(expected ?? action.label);
  });

  it('offers End maintenance on the row, and Start maintenance again once the lease ended', () => {
    const leased = rowMenu(row({ maintenanceUntil: running() }));
    expect(leased).toContain('maintenance-off');
    expect(leased).not.toContain('maintenance-on');
    const after = rowMenu(row({ maintenanceUntil: ended() }));
    expect(after).toContain('maintenance-on');
    expect(after).not.toContain('maintenance-off');
  });

  it('counts as eligible for End maintenance, ticked rows of a page that is gone included', () => {
    const off = action('maintenance-off');
    const leased = row({ maintenanceUntil: running() });
    expect(off.appliesTo(leased)).toBe(true);
    expect(off.appliesToFacts?.(deviceRowFacts(leased))).toBe(true);
    expect(off.appliesTo(row({ maintenanceUntil: ended() }))).toEqual({ reason: t('deviceListV2.actions.reasons.notInMaintenance') });
    expect(off.appliesTo(row({ status: 'decommissioned', maintenanceUntil: running() }))).not.toBe(true);
  });

  it('keeps its live actions: the device is connected', () => {
    expect(action('connect').appliesTo(row({ maintenanceUntil: running() }))).toBe(true);
    expect(action('wake').appliesTo(row({ maintenanceUntil: running() }))).not.toBe(true);
  });
});

describe('row menu order', () => {
  const order = (can: (resource: PermissionResource, action: PermissionAction) => boolean) => build({ can }).map((a) => a.id);

  it('starts with the live session, Run script, chat and details', () => {
    const rowIds = build().filter((a) => a.surfaces.includes('row')).map((a) => a.id);
    expect(rowIds.slice(0, 6)).toEqual(['connect', 'terminal', 'connect-with', 'run-script', 'start-chat', 'edit-details']);
  });

  it('is the same for every user: a missing permission takes actions out and moves none', () => {
    const full = order(allowAll);
    const permissions = [...new Set(DEVICE_ACTION_IDS.map(deviceActionPermission))];
    for (const missing of permissions) {
      const left = order((resource, a) => `${resource}:${a}` !== missing);
      expect({ missing, ids: left }).toEqual({ missing, ids: full.filter((id) => left.includes(id)) });
      const only = order((resource, a) => `${resource}:${a}` === missing);
      expect({ only: missing, ids: only }).toEqual({ only: missing, ids: full.filter((id) => only.includes(id)) });
    }
  });
});
