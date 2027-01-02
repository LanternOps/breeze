import { render, screen, fireEvent } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import DeviceCard from './DeviceCard';
import type { Device, DeviceStatus } from './deviceTypes';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn()
}));

const perms = vi.hoisted(() => ({ granted: new Set<string>() }));
vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: (r: string, a: string) => perms.granted.has(`${r}:${a}`) }),
}));

const fetchWithAuthMock = vi.mocked(fetchWithAuth);

const makeJsonResponse = (payload: unknown): Response =>
  ({
    ok: true,
    status: 200,
    statusText: 'OK',
    json: vi.fn().mockResolvedValue(payload)
  }) as unknown as Response;

const baseDevice: Device = {
  id: 'device-1',
  hostname: 'edge-01',
  os: 'windows',
  osVersion: '11',
  status: 'online',
  cpuPercent: 58,
  ramPercent: 71,
  lastSeen: '2026-02-09T10:00:00.000Z',
  orgId: 'org-1',
  orgName: 'Org One',
  siteId: 'site-1',
  siteName: 'HQ',
  agentVersion: '1.0.0',
  tags: []
};

function openCardMenu(status: DeviceStatus, onAction = vi.fn()) {
  const device: Device = { ...baseDevice, status };
  render(<DeviceCard device={device} onAction={onAction} />);
  fireEvent.click(screen.getByLabelText(`Actions for ${device.hostname}`));
  return { onAction };
}

// #14316: the card draws the shared ActionMenu, as the table row does. A gated
// item is `aria-disabled` (still reachable by the arrow keys) with its reason as
// a visible second line, so the reason is part of its accessible name.
const terminalBtn = () => screen.getByRole('menuitem', { name: /remote terminal/i });
const runScriptBtn = () => screen.getByRole('menuitem', { name: /run script/i });
const rebootBtn = () => screen.getByRole('menuitem', { name: /^reboot/i });
const expectDisabled = (el: HTMLElement) => expect(el).toHaveAttribute('aria-disabled', 'true');
const expectEnabled = (el: HTMLElement) => expect(el).not.toHaveAttribute('aria-disabled');

beforeEach(() => {
  vi.clearAllMocks();
  // Exercise status gates with permission for each command and removal.
  perms.granted = new Set(['remote:access', 'scripts:execute', 'devices:execute', 'devices:delete']);
  fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ metrics: [] }));
});

// #2488: the grid DeviceCard menu previously had zero gating — Run Script fired
// on decommissioned devices (reproducing #2426 in grid view) and Remote
// Terminal fired doomed requests on offline devices.
describe('DeviceCard action gating (#2488)', () => {
  it('hides Remote Terminal without remote:access (the terminal session requires it)', () => {
    perms.granted = new Set(['devices:read', 'scripts:execute']);
    openCardMenu('online');
    expect(runScriptBtn()).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: /remote terminal/i })).toBeNull();
  });

  it.each([
    ['wake', 'offline', 'wake'],
    ['move-site', 'online', 'move-site'],
    ['maintenance-on', 'online', 'maintenance'],
    ['maintenance-off', 'maintenance', 'maintenance'],
  ] as const)('dispatches %s and closes the menu without opening the card', (id, status, action) => {
    perms.granted.add('devices:write');
    const device: Device = { ...baseDevice, status,
      wakeAvailability: { show: true, mode: 'always', state: 'ready', testWakeAllowed: false, flaggedTimeouts: false },
    };
    const onAction = vi.fn();
    const onClick = vi.fn();
    render(<DeviceCard device={device} onClick={onClick} onAction={onAction} />);
    fireEvent.click(screen.getByTestId(`device-${device.id}-actions-menu`));
    const item = document.querySelector(`[data-device-action="${id}"]`)!;
    fireEvent.click(item);
    expect(onAction).toHaveBeenCalledWith(action, device);
    expect(onClick).not.toHaveBeenCalled();
    expect(item).not.toBeInTheDocument();
  });

  it('online device: all command actions are enabled', () => {
    openCardMenu('online');
    expectEnabled(terminalBtn());
    expectEnabled(runScriptBtn());
    expectEnabled(rebootBtn());
  });

  it('offline device: Remote Terminal (live session) is disabled; queued commands stay enabled', () => {
    const { onAction } = openCardMenu('offline');

    expectDisabled(terminalBtn());
    // Queued commands run on reconnect, so offline devices keep them.
    expectEnabled(runScriptBtn());
    expectEnabled(rebootBtn());

    // The real failure mode is a disabled gate that still dispatches.
    fireEvent.click(terminalBtn());
    expect(onAction).not.toHaveBeenCalledWith('terminal', expect.anything());
  });

  // Remote Terminal is the one live-session action on this card, so a disabled
  // device must get a tooltip naming its ACTUAL status (not a blanket "not
  // online"). This asserts the wiring to the shared per-status map in
  // bulkActionGating.ts, not just the strings.
  it.each([
    ['offline', 'Device is offline'],
    ['maintenance', 'Device is in maintenance mode'],
    ['decommissioned', 'Device is removed'],
    ['quarantined', 'Device is quarantined'],
    ['updating', 'Device is updating'],
    ['pending', 'Device is pending enrollment'],
  ] as const)(
    'Remote Terminal on a %s device is disabled and names the actual status',
    (status, expectedTitle) => {
      openCardMenu(status);
      // The gate and the reason come from independent fields, so assert
      // both: the reason alone does NOT imply the gate is actually applied.
      expectDisabled(terminalBtn());
      expect(terminalBtn()).toHaveTextContent(expectedTitle);
    },
  );

  // The mirror of the above for QUEUED commands: these must stay ENABLED on
  // every non-decommissioned status. Disabling them is a capability removal
  // (the command would have run on reconnect), which is the regression #2426
  // and #2465 were both about — and it is invisible to a tooltip-only test.
  it.each(['offline', 'maintenance', 'quarantined', 'updating', 'pending'] as const)(
    'Run Script and Reboot stay enabled on a %s device',
    (status) => {
      const { onAction } = openCardMenu(status);

      expectEnabled(runScriptBtn());
      expectEnabled(rebootBtn());

      fireEvent.click(rebootBtn());
      expect(onAction).toHaveBeenCalledWith('reboot', expect.objectContaining({ status }));
    },
  );

  it('an enabled action carries no reason line', () => {
    openCardMenu('online');
    expect(terminalBtn()).toHaveAccessibleName('Remote Terminal');
    expect(runScriptBtn()).toHaveAccessibleName('Run script');
    expect(rebootBtn()).toHaveAccessibleName('Reboot');
  });

  it('decommissioned device: queued commands + live session all disabled and do not dispatch', () => {
    const { onAction } = openCardMenu('decommissioned');

    expectDisabled(runScriptBtn());
    expectDisabled(rebootBtn());
    expectDisabled(terminalBtn());

    fireEvent.click(runScriptBtn());
    fireEvent.click(rebootBtn());
    fireEvent.click(terminalBtn());
    expect(onAction).not.toHaveBeenCalled();
  });

  // #3987 fix wave 2: the entire `status === 'decommissioned'` menu branch —
  // including the pre-existing Restore button, not just the new
  // permanent-delete one — had never been rendered by a test. Pair every
  // negative with a positive: a lone .not.toBeInTheDocument() would pass
  // whether or not the branch is wired correctly.
  it('decommissioned device: shows Restore + permanent delete, not the remove action', () => {
    openCardMenu('decommissioned');

    expect(screen.getByTestId('device-device-1-action-restore')).toBeInTheDocument();
    expect(screen.getByTestId('device-device-1-action-permanent-delete')).toBeInTheDocument();
    expect(screen.queryByTestId('device-device-1-action-remove')).not.toBeInTheDocument();
  });

  it('non-decommissioned device: shows the remove action, not Restore/permanent-delete', () => {
    openCardMenu('online');

    expect(screen.getByTestId('device-device-1-action-remove')).toBeInTheDocument();
    expect(screen.queryByTestId('device-device-1-action-restore')).not.toBeInTheDocument();
    expect(screen.queryByTestId('device-device-1-action-permanent-delete')).not.toBeInTheDocument();
  });
});

// #2630: a `title` never renders on touch, and a `disabled` button is removed
// from the tab order, so for a keyboard or screen-reader user the reason was
// unreachable. In the shared menu a gated item stays in the arrow-key order
// (`aria-disabled`, not `disabled`) and shows its reason as visible text inside
// the item, which is also read as part of its name (#14316).
describe('DeviceCard disabled-action reason is reachable without hover (#2630)', () => {
  it('online device: no gate, so no reason on any action', () => {
    openCardMenu('online');
    expect(terminalBtn()).toHaveAccessibleName('Remote Terminal');
    expect(runScriptBtn()).toHaveAccessibleName('Run script');
  });

  it('offline device: the reason is on the live-session action only, and the arrow keys reach it', () => {
    openCardMenu('offline');
    expect(terminalBtn()).toHaveAccessibleName(/Device is offline/);
    expect(terminalBtn()).not.toBeDisabled();
    // Run Script still runs (queued): it says when, and carries no reason.
    expect(runScriptBtn()).toHaveAccessibleName('Run script when online');

    const items = screen.getAllByRole('menuitem');
    const terminalAt = items.indexOf(terminalBtn());
    items[0].focus();
    for (let i = 0; i < terminalAt; i += 1) fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    expect(terminalBtn()).toHaveFocus();
  });

  it('decommissioned device: every gated command states why', () => {
    openCardMenu('decommissioned');
    for (const btn of [terminalBtn(), runScriptBtn(), rebootBtn()]) {
      expectDisabled(btn);
      expect(btn).toHaveAccessibleName(/Device is removed/);
    }
  });
});
