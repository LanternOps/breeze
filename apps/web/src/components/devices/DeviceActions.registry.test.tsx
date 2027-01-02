import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PermissionAction, PermissionResource } from '@breeze/shared';

// #13852 W3a3: the device record page reads the device list's action registry
// (`list/deviceActions.ts`, the `record` surface) for each action's label,
// permission and `appliesTo` reason, so a device in a given state is gated
// the same way on the record page as in the list (#13116 is what drift does).

const h = vi.hoisted(() => ({ granted: null as Set<string> | null, phone: false }));
const allowed = (r: string, a: string) => h.granted === null || h.granted.has(`${r}:${a}`);
vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: (r: string, a: string) => allowed(r, a) }),
  hasPermission: (_p: unknown, r: string, a: string) => allowed(r, a),
}));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: (sel: (s: { tokens: null; user: undefined }) => unknown) => sel({ tokens: null, user: undefined }),
}));
vi.mock('@/hooks/useMediaQuery', () => ({ useMediaQuery: () => h.phone }));
vi.mock('@/lib/moveOrgCapability', () => ({ useCanMoveDeviceOrg: () => false }));
vi.mock('../shared/Toast', async () => {
  const actual = await vi.importActual<typeof import('../shared/Toast')>('../shared/Toast');
  return { ...actual, showToast: vi.fn() };
});

import { i18n } from '../../lib/i18n';
import type { DeviceRow } from '../../lib/deviceList/types';
import DeviceActions from './DeviceActions';
import type { Device, DeviceStatus } from './deviceTypes';
import {
  DEVICE_ACTION_IDS,
  DEVICE_RECORD_ACTION_IDS,
  buildDeviceActions,
  type DeviceAction,
  type DeviceActionId,
  type DeviceMenuFacts,
} from './list/deviceActions';
import { DEVICE_RECORD_ONLY_ACTION_IDS, type DeviceRecordFacts } from './list/deviceRecordActions';
import { listSourceFiles, stripComments, WEB_SRC } from '@/lib/__tests__/uiCoherenceGuard';

const t = i18n.getFixedT('en', 'devices');

const base: Device = {
  id: 'device-1',
  hostname: 'edge-01',
  os: 'windows',
  osVersion: '11',
  status: 'online',
  cpuPercent: 10,
  ramPercent: 20,
  lastSeen: '2026-06-29T10:00:00.000Z',
  orgId: 'org-1',
  orgName: 'Org One',
  siteId: 'site-1',
  siteName: 'HQ',
  agentVersion: '1.0.0',
  tags: [],
};

const STATUSES: DeviceStatus[] = ['online', 'offline', 'maintenance', 'decommissioned', 'quarantined', 'updating', 'pending'];

/** The list's registry, as the list builds it for the same user (or, with `all`, for a user with every grant). */
function listRegistry(all = false): Map<DeviceActionId, DeviceAction> {
  const can = (r: PermissionResource, a: PermissionAction) => all || allowed(r, a);
  const handlers = Object.fromEntries(DEVICE_ACTION_IDS.map((id) => [id, async () => {}]));
  return new Map(buildDeviceActions({ t, can, handlers, messagingEnabled: true }).map((a) => [a.id as DeviceActionId, a]));
}

const label = (id: DeviceActionId) => listRegistry(true).get(id)!.label;

/** The reason the list gives for this action on an agent row in `status`; undefined when it applies. */
function listReason(id: DeviceActionId, status: string): string | undefined {
  const verdict = listRegistry().get(id)!.appliesTo({ class: 'agent', status, orgId: 'org-1', siteId: 'site-1' } as DeviceRow);
  return verdict === true ? undefined : verdict.reason;
}

const openMore = () => userEvent.click(screen.getByTestId('device-actions-menu'));
const openPower = () => userEvent.click(screen.getByTestId('device-power-menu'));

beforeEach(() => {
  h.granted = null;
  h.phone = false;
});

describe('record surface', () => {
  it('is what the record page reads', () => {
    expect([...DEVICE_RECORD_ACTION_IDS].sort()).toEqual(
      [...listRegistry().values()].filter((a) => a.surfaces.includes('record')).map((a) => a.id).sort(),
    );
  });
});

describe('labels come from the registry', () => {
  it('an online agent: Run script, the power commands, deploy, maintenance, site and removal', async () => {
    render(<DeviceActions device={base} />);
    expect(screen.getByRole('button', { name: label('run-script') })).toBeInTheDocument();

    await openPower();
    for (const id of ['reboot', 'reboot-safe-mode', 'shutdown'] as const) {
      expect(screen.getByRole('menuitem', { name: label(id) }), id).toBeInTheDocument();
    }
    // Maintenance is a server-side flag, listed once in More actions (#14316).
    expect(screen.queryByRole('menuitem', { name: label('maintenance-on') })).toBeNull();
    await userEvent.keyboard('{Escape}');

    await openMore();
    for (const id of ['deploy-software', 'maintenance-on', 'move-site', 'decommission'] as const) {
      expect(screen.getByRole('menuitem', { name: label(id) }), id).toBeInTheDocument();
    }
  });

  it('a device in maintenance offers the registry\'s maintenance-off', async () => {
    render(<DeviceActions device={{ ...base, status: 'maintenance' }} />);
    await openMore();
    expect(screen.getByRole('menuitem', { name: label('maintenance-off') })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: label('maintenance-on') })).toBeNull();
  });

  it('a removed device offers the registry\'s restore and permanent delete', async () => {
    render(<DeviceActions device={{ ...base, status: 'decommissioned' }} />);
    await openMore();
    expect(screen.getByRole('menuitem', { name: label('restore') })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: label('permanent-delete') })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: label('decommission') })).toBeNull();
  });

  it('an offline agent offers the registry\'s Wake', () => {
    render(<DeviceActions device={{ ...base, status: 'offline' }} />);
    expect(screen.getByRole('button', { name: label('wake') })).toBeInTheDocument();
  });

  it('the menu at phone width reads the same labels', async () => {
    h.phone = true;
    render(<DeviceActions device={base} />);
    await openMore();
    for (const id of ['reboot', 'reboot-safe-mode', 'deploy-software', 'move-site', 'maintenance-on', 'decommission'] as const) {
      expect(screen.getByRole('menuitem', { name: label(id) }), id).toBeInTheDocument();
    }
  });
});

describe('the list\'s rules these cases rely on', () => {
  it('queues Run script for an offline agent and refuses it only for a removed one (#13116)', () => {
    expect(listReason('run-script', 'offline')).toBeUndefined();
    expect(listReason('run-script', 'decommissioned')).toBeDefined();
  });

  it('needs an online agent for Connect', () => {
    expect(listReason('connect', 'online')).toBeUndefined();
    expect(listReason('connect', 'offline')).toBeDefined();
  });
});

/** Maintenance is no connection state: the record decides by when the device was last seen (DeviceActions.maintenance.test.tsx). */
const CONNECTION_STATES = STATUSES.filter((status) => status !== 'maintenance');

describe.each(CONNECTION_STATES)('a %s agent: the record page gives the list\'s reason', (status) => {
  it('Run script is disabled exactly when the list disables it, with the same reason (#13116)', () => {
    render(<DeviceActions device={{ ...base, status }} />);
    const reason = listReason('run-script', status);
    const runScript = screen.getByRole('button', { name: /run script/i });
    if (reason === undefined) {
      expect(runScript).not.toHaveAttribute('aria-disabled');
    } else {
      expect(runScript).toHaveAttribute('aria-disabled', 'true');
      expect(runScript).toHaveAttribute('title', reason);
    }
  });

  it('live sessions give the reason the list\'s Connect gives; the Power menu opens exactly when the list offers Reboot', () => {
    render(<DeviceActions device={{ ...base, status }} />);
    const reason = listReason('connect', status);
    const connect = screen.getByRole('button', { name: /^connect desktop/i });
    const power = screen.getByTestId('device-power-menu');
    if (reason === undefined) {
      expect(connect).not.toBeDisabled();
    } else {
      expect(connect).toHaveAttribute('title', reason);
      expect(screen.getByRole('button', { name: /remote tools/i })).toHaveAttribute('title', reason);
    }
    const rebootReason = listReason('reboot', status);
    if (rebootReason === undefined) expect(power).not.toHaveAttribute('aria-disabled');
    else expect(power).toHaveAttribute('title', rebootReason);
  });
});

describe.each(CONNECTION_STATES)('a %s agent at phone width', (status) => {
  it('live actions and the power commands but Reboot give the reason the list\'s Connect gives', async () => {
    h.phone = true;
    render(<DeviceActions device={{ ...base, status }} />);
    await openMore();
    const reason = listReason('connect', status);
    for (const id of ['connect-desktop', 'remote-tools', 'refresh-inventory', 'reboot-safe-mode', 'force-reboot', 'shutdown']) {
      const item = document.querySelector<HTMLElement>(`[role="menuitem"][data-device-action="${id}"]`)!;
      expect(item.getAttribute('aria-disabled'), id).toBe(reason === undefined ? null : 'true');
      if (reason !== undefined) expect(item, id).toHaveTextContent(reason);
    }
    const reboot = document.querySelector<HTMLElement>('[role="menuitem"][data-device-action="reboot"]')!;
    const rebootReason = listReason('reboot', status);
    expect(reboot.getAttribute('aria-disabled')).toBe(rebootReason === undefined ? null : 'true');
    if (rebootReason !== undefined) expect(reboot).toHaveTextContent(rebootReason);
  });
});

describe('permissions come from the registry', () => {
  it('a read-only user is offered none of the record actions', async () => {
    h.granted = new Set(['devices:read']);
    render(<DeviceActions device={base} />);
    expect(screen.queryByRole('button', { name: /run script/i })).toBeNull();
    // Nothing the user may do is in the Power menu, so it is not drawn.
    expect(screen.queryByTestId('device-power-menu')).toBeNull();
    // Nor is anything in More, so it is not drawn either (#14309).
    expect(screen.queryByTestId('device-actions-menu')).toBeNull();
    for (const id of ['deploy-software', 'maintenance-on', 'move-site', 'decommission'] as const) {
      expect(screen.queryByRole('menuitem', { name: label(id) }), id).toBeNull();
    }
  });

  it('each grant brings back the actions the registry ties to it', async () => {
    h.granted = new Set(['scripts:execute', 'devices:write']);
    render(<DeviceActions device={base} />);
    expect(screen.getByRole('button', { name: label('run-script') })).toBeInTheDocument();
    // devices:write brings maintenance back, in More actions only; no Power menu.
    expect(screen.queryByTestId('device-power-menu')).toBeNull();
    await openMore();
    expect(screen.getByRole('menuitem', { name: label('maintenance-on') })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: label('move-site') })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: label('deploy-software') })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: label('decommission') })).toBeNull();
  });
});

// #14902 (OD-P7): what only this page can do is in the registry too, for the record surface alone.
describe('the record page\'s own actions', () => {
  const recordOnly = (can: (r: PermissionResource, a: PermissionAction) => boolean) => new Map(buildDeviceActions({
    t, can, messagingEnabled: true,
    handlers: Object.fromEntries([...DEVICE_ACTION_IDS, ...DEVICE_RECORD_ONLY_ACTION_IDS].map((id) => [id, async () => {}])),
  }).filter((a) => (DEVICE_RECORD_ONLY_ACTION_IDS as readonly string[]).includes(a.id)).map((a) => [a.id, a]));
  const facts = (status: string, record: Partial<DeviceRecordFacts> = {}): DeviceMenuFacts => ({
    class: 'agent', status, orgId: 'org-1',
    record: { os: 'windows', agentVersion: '9.0.0', vendorUpdates: { lane: 'dell', closed: false, observe: false }, ...record },
  } as DeviceMenuFacts);

  it.each([
    ['isolation', ['devices:execute'], undefined],
    ['connect-desktop', [], 'Device is offline'], // disabled, not hidden, without remote:access (#11621)
    ['remote-tools', ['devices:execute'], 'Device is offline'],
    ['refresh-inventory', ['devices:execute'], 'Device is offline'],
    ['vendor-updates', ['devices:execute'], 'Device is offline'],
    ['install-homebrew', ['devices:execute'], undefined],
    ['clear-sessions', ['remote:access', 'devices:read'], undefined],
    ['restart-agent', ['devices:recover_agent'], undefined],
    ['move-org', ['devices:write', 'organizations:write'], undefined],
    ['force-reboot', ['devices:execute'], 'Device is offline'],
  ] as const)('%s: each has the permission and the block reason it has today', (id, needs, offlineReason) => {
    const has = (grants: readonly string[]) => recordOnly((r, a) => grants.includes(`${r}:${a}`)).has(id);
    expect(has(needs)).toBe(true);
    for (const missing of needs) expect(has(needs.filter((p) => p !== missing)), missing).toBe(false);
    const action = recordOnly(() => true).get(id)!;
    expect(action.appliesToFacts!(facts('online') as never)).toBe(true);
    expect(action.appliesToFacts!(facts('offline') as never)).toEqual(offlineReason ? { reason: offlineReason } : true);
  });

  it('covers every record-only action above', () => {
    expect([...recordOnly(() => true).keys()].sort()).toEqual([...DEVICE_RECORD_ONLY_ACTION_IDS].sort());
  });

  it('none appears in a row menu or the bulk bar', () => {
    for (const action of recordOnly(() => true).values()) expect({ id: action.id, on: action.surfaces }).toEqual({ id: action.id, on: ['record'] });
    expect(DEVICE_ACTION_IDS.filter((id) => (DEVICE_RECORD_ONLY_ACTION_IDS as readonly string[]).includes(id))).toEqual([]);
  });

  it('only the record page asks the registry for them', () => {
    // The command palette, the other device lists and the card do not name them.
    const users = listSourceFiles(['.ts', '.tsx']).filter((file) => /deviceRecordActions|DEVICE_RECORD_ONLY/.test(
      stripComments(readFileSync(join(WEB_SRC, file), 'utf8'))));
    expect(users.sort()).toEqual([
      'components/devices/DeviceActions.tsx',
      'components/devices/list/deviceActions.ts',
      'components/devices/list/deviceRecordActions.ts',
    ]);
  });

  it('restart agent stays available on a silent device', async () => {
    render(<DeviceActions device={{ ...base, status: 'offline', watchdogStatus: 'failover' }} />);
    await openMore();
    expect(screen.getByTestId('device-action-restart-agent')).not.toHaveAttribute('aria-disabled');
  });
});
