import { render, screen, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import DeviceActions from './DeviceActions';
import type { Device } from './deviceTypes';

// ConnectDesktopButton (rendered inside DeviceActions) imports fetchWithAuth and
// the Toast helper. Mock both so the action bar renders without touching the
// network or the toast store.
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  // useJwtClaims / usePermissions read the store; tokens:null = unresolved,
  // user:undefined = no permissions, so nothing new is offered by default.
  useAuthStore: (sel: (s: { tokens: null; user: undefined }) => unknown) => sel({ tokens: null, user: undefined }),
}));

const { canMoveOrgMock } = vi.hoisted(() => ({ canMoveOrgMock: vi.fn(() => false) }));
vi.mock('@/lib/moveOrgCapability', () => ({ useCanMoveDeviceOrg: canMoveOrgMock }));

vi.mock('../shared/Toast', async () => {
  const actual = await vi.importActual<typeof import('../shared/Toast')>('../shared/Toast');
  return {
    ...actual,
    showToast: vi.fn(),
  };
});

const baseDevice: Device = {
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

const onlineDevice: Device = { ...baseDevice, status: 'online' };
const offlineDevice: Device = { ...baseDevice, status: 'offline' };
const maintenanceDevice: Device = { ...baseDevice, status: 'maintenance' };
const updatingDevice: Device = { ...baseDevice, status: 'updating' };
const quarantinedDevice: Device = { ...baseDevice, status: 'quarantined' };

// A policy that forbids remote tools, so we can exercise the `offlineTitle ??
// (policy message)` tooltip precedence introduced by #2078.
const remoteToolsDeniedPolicy = {
  webrtcDesktop: true,
  vncRelay: true,
  remoteTools: false,
  clipboardHostToViewer: false,
  audioHostToViewer: false,
  clipboardViewerToHost: true,
  enableProxy: false,
  policyName: 'Locked Down',
  policyId: 'policy-1',
};

// Native disabled buttons aren't reported as disabled via getByRole's name in
// every jsdom case, so query the DOM element directly and read its props.
// Menu items and the Power trigger use aria-disabled (so the reason stays
// keyboard-reachable); header buttons keep the native attribute.
const expectUnavailable = (el: HTMLElement) =>
  expect(el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true').toBe(true);
const button = (name: RegExp) =>
  screen.queryByRole('menuitem', { name }) ?? screen.getByRole('button', { name });

it('words ending maintenance the same in the menu item, the dialog title and the dialog button', async () => {
  const onAction = vi.fn();
  render(<DeviceActions device={{ ...onlineDevice, maintenanceUntil: new Date(Date.now() + 3600000).toISOString() }} onAction={onAction} />);
  await userEvent.click(screen.getByTestId('device-actions-menu'));
  expect(screen.queryByRole('menuitem', { name: /^start maintenance$/i })).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole('menuitem', { name: 'End maintenance' }));
  expect(onAction).not.toHaveBeenCalled();
  expect(screen.getByRole('heading', { name: 'End maintenance' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'End maintenance' })).toBeInTheDocument();
  expect(screen.getByText('End maintenance for edge-01?')).toBeInTheDocument();
});

// #10922 — the device header forwards the detail endpoint's tool list to the
// real Connect Desktop button, which turns it into a split button.
const originalMatchMedia = window.matchMedia;
function atPhoneWidth() {
  window.matchMedia = ((query: string) => ({
    matches: query.includes('max-width'),
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
}
afterEach(() => { window.matchMedia = originalMatchMedia; });

describe('DeviceActions — Connect Desktop tool menu (#10922)', () => {
  it('forwards the device\'s remote tools so Connect Desktop offers the menu', async () => {
    render(
      <DeviceActions
        device={{
          ...onlineDevice,
          remoteAccessProviders: [
            { id: 'rustdesk', label: 'RustDesk', kind: 'protocol' },
            { id: 'anydesk', label: 'AnyDesk', kind: 'protocol' },
          ],
          remoteAccessDefaultProviderId: 'rustdesk',
        }}
      />,
    );

    await userEvent.click(screen.getByRole('button', { name: /choose how to connect/i }));
    expect(screen.getByRole('menuitem', { name: 'AnyDesk' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'Built-in viewer' })).toBeInTheDocument();
  });

  it('shows the plain button when the device has no remote tools', () => {
    render(<DeviceActions device={onlineDevice} />);

    expect(screen.queryByRole('button', { name: /choose how to connect/i })).not.toBeInTheDocument();
  });
});

describe('DeviceActions — offline gating (issue #2013)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('online device', () => {
    it('leaves Connect Desktop, Power, Run Script and Remote Tools all enabled', () => {
      render(<DeviceActions device={onlineDevice} />);

      expect(button(/run script/i)).not.toBeDisabled();
      expect(button(/^connect desktop/i)).not.toBeDisabled();
      expect(button(/remote tools/i)).not.toBeDisabled();
      expect(button(/^power$/i)).not.toBeDisabled();
    });

    it('does not render the Wake button when the device is online', () => {
      render(<DeviceActions device={onlineDevice} />);
      expect(screen.queryByRole('button', { name: /^wake$/i })).toBeNull();
    });
  });

  describe('offline device', () => {
    it('disables Connect Desktop with the "Device is offline" tooltip', () => {
      render(<DeviceActions device={offlineDevice} />);

      const connect = button(/^connect desktop/i);
      expectUnavailable(connect);
      expect(connect).toHaveAttribute('title', 'Device is offline');
    });

    it('disables the Power button with the "Device is offline" tooltip', () => {
      render(<DeviceActions device={offlineDevice} />);

      const power = button(/^power$/i);
      expectUnavailable(power);
      expect(power).toHaveAttribute('title', 'Device is offline');
    });

    // Remote Tools is a live session — disabled-when-offline is CORRECT.
    // Run Script is a queued command delivered on reconnect, so it stays
    // enabled and says it will wait (#13116; DeviceActions.queuedRunScript.test.tsx).
    it('keeps Remote Tools disabled with the offline tooltip, while Run Script queues', () => {
      render(<DeviceActions device={offlineDevice} />);

      const runScript = button(/run script when online/i);
      expect(runScript).not.toHaveAttribute('aria-disabled');

      const remoteTools = button(/remote tools/i);
      expectUnavailable(remoteTools);
      expect(remoteTools).toHaveAttribute('title', 'Device is offline');
    });

    it('keeps Wake ENABLED — Wake-on-LAN is intended for offline devices', () => {
      render(<DeviceActions device={offlineDevice} />);

      const wake = button(/^wake$/i);
      expect(wake).toBeInTheDocument();
      expect(wake).not.toBeDisabled();
    });
  });

  // Intermediate statuses (maintenance/updating/quarantined/decommissioned/pending).
  // Before #2078 the action bar gated on `=== 'offline'`, so these buttons stayed
  // enabled AND showed the wrong "Device is offline" copy. They are now disabled
  // with a status-accurate tooltip, which is what these tests pin.
  //
  // CORRECTION (#2426): an earlier version of this comment claimed the agent
  // "can't service a live session or command" in these states and that the API
  // "rejects [them] with 'Device is not online'". That is true of LIVE SESSIONS
  // (Connect Desktop, Remote Terminal, Remote Tools) only. QUEUED COMMANDS
  // (Run Script, Reboot, Shutdown, Refresh) are inserted as pending
  // `device_commands` and claimed on the agent's next poll — the API refuses
  // them only for `decommissioned`. So for the power/refresh commands these
  // gates are stricter than the API requires; the tests below pin existing
  // behaviour, they do not certify it as correct. Run Script now queues for
  // these statuses (#13116). See the category note in DeviceActions.tsx.
  describe('intermediate (non-online, non-offline) statuses — issue #2078', () => {
    it('disables session/command buttons for a device in maintenance that is gone, while Run Script queues', () => {
      render(<DeviceActions device={maintenanceDevice} />);

      expect(button(/run script when online/i)).not.toHaveAttribute('aria-disabled');
      expectUnavailable(button(/^connect desktop/i));
      expectUnavailable(button(/remote tools/i));
      expectUnavailable(button(/^power$/i));
    });

    it('gives a device in maintenance that is gone its connection state as the reason; a live session is refused for maintenance', () => {
      render(<DeviceActions device={maintenanceDevice} />);

      const connect = button(/^connect desktop/i);
      expect(connect).toHaveAttribute('title', 'Device is in maintenance mode');
      expect(button(/^power$/i)).toHaveAttribute('title', 'Device is offline');
    });

    it('uses a status-accurate tooltip for an updating device', () => {
      render(<DeviceActions device={updatingDevice} />);

      expectUnavailable(button(/^power$/i));
      expect(button(/^power$/i)).toHaveAttribute('title', 'Device is updating');
      expect(button(/run script/i)).toHaveAttribute(
        'title',
        'Device is updating. The script is queued and runs when the device next checks in.',
      );
    });

    it('does not render the Wake button for a non-offline unavailable status', () => {
      render(<DeviceActions device={quarantinedDevice} />);

      // Wake is Wake-on-LAN — only meaningful for a genuinely offline device.
      expect(screen.queryByRole('button', { name: /^wake$/i })).toBeNull();
      expectUnavailable(button(/^power$/i));
      expect(button(/^power$/i)).toHaveAttribute('title', 'Device is quarantined');
    });
  });

  // The Remote Tools tooltip is the one predicate whose SHAPE changed in #2078:
  // it went from `offline ? "offline" : policy ? "…policy…" : undefined` to
  // `offlineTitle ?? (policy ? "…policy…" : undefined)`. Lock both branches of
  // that `??` so a future refactor can't silently drop the policy message or
  // flip the precedence.
  describe('Remote Tools policy tooltip precedence — issue #2078', () => {
    it('shows the policy tooltip (not a status one) when online but remote tools are policy-disabled', () => {
      const device: Device = { ...onlineDevice, remoteAccessPolicy: remoteToolsDeniedPolicy };
      render(<DeviceActions device={device} />);

      const remoteTools = button(/remote tools/i);
      expectUnavailable(remoteTools);
      expect(remoteTools).toHaveAttribute('title', 'Remote tools disabled by policy "Locked Down"');
    });

    it('prefers the status tooltip over the policy tooltip when the device is also not online', () => {
      const device: Device = { ...updatingDevice, remoteAccessPolicy: remoteToolsDeniedPolicy };
      render(<DeviceActions device={device} />);

      const remoteTools = button(/remote tools/i);
      expectUnavailable(remoteTools);
      expect(remoteTools).toHaveAttribute('title', 'Device is updating');
    });
  });

  // At phone width these are items of More actions, not header buttons. A menu
  // item says why it is disabled in text, not in a hover title.
  describe('phone width', () => {
    beforeEach(atPhoneWidth);
    const menuItem = (name: RegExp) => screen.getByRole('menuitem', { name });

    it('disables Connect Desktop when offline (with the offline tooltip) but keeps Wake enabled', () => {
      render(<DeviceActions device={offlineDevice} />);

      fireEvent.click(screen.getByTestId('device-actions-menu'));

      const connect = menuItem(/^connect desktop/i);
      expectUnavailable(connect);
      expect(connect).toHaveTextContent('Device is offline');

      const wake = button(/^wake$/i);
      expect(wake).toBeInTheDocument();
      expect(wake).not.toBeDisabled();
    });

    it('leaves Connect Desktop enabled when online', () => {
      render(<DeviceActions device={onlineDevice} />);

      fireEvent.click(screen.getByTestId('device-actions-menu'));

      expect(menuItem(/^connect desktop/i)).not.toHaveAttribute('aria-disabled');
    });

    // `offline` satisfies BOTH the old `=== 'offline'` and the new
    // `!== 'online'` predicate, so an offline-only test can't tell the
    // fix from the bug. An intermediate status can — the menu must
    // disable session/command actions and show the status-accurate tooltip.
    it('disables session/command actions for an intermediate status (updating) and shows the status tooltip', () => {
      render(<DeviceActions device={updatingDevice} />);

      fireEvent.click(screen.getByTestId('device-actions-menu'));

      expectUnavailable(menuItem(/^reboot\s*device is updating$/i));
      expect(button(/run script when online/i)).not.toHaveAttribute('aria-disabled');
      const connect = menuItem(/^connect desktop/i);
      expectUnavailable(connect);
      expect(connect).toHaveTextContent('Device is updating');
      expect(screen.queryByRole('button', { name: /^wake$/i })).toBeNull();
    });
  });

  // #3987: the overflow menu never branched on device status, so an
  // already-decommissioned device still offered the (destructive, API-rejected)
  // decommission action, and a decommissioned device never offered permanent
  // delete from this menu at all. Asserted against data-testid + the onAction
  // callback rather than label text — Task 2 renames the underlying locale
  // values, and these testids are stable across that rename.
  describe('menu parity on removed devices (#3987)', () => {
    const decommissionedDevice: Device = { ...baseDevice, status: 'decommissioned' };

    it('offers Restore and Delete permanently — not Remove — on a removed device', async () => {
      const user = userEvent.setup();
      const onAction = vi.fn();
      render(<DeviceActions device={decommissionedDevice} onAction={onAction} />);

      await user.click(screen.getByTestId('device-actions-menu'));

      expect(screen.queryByTestId('device-action-remove')).not.toBeInTheDocument();
      expect(screen.getByTestId('device-action-restore')).toBeInTheDocument();
      expect(screen.getByTestId('device-action-permanent-delete')).toBeInTheDocument();

      await user.click(screen.getByTestId('device-action-restore'));
      expect(onAction).toHaveBeenCalledWith('restore', expect.objectContaining({ status: 'decommissioned' }));
    });

    it('permanent delete dispatches the permanent-delete action', async () => {
      const user = userEvent.setup();
      const onAction = vi.fn();
      render(<DeviceActions device={decommissionedDevice} onAction={onAction} />);

      await user.click(screen.getByTestId('device-actions-menu'));
      await user.click(screen.getByTestId('device-action-permanent-delete'));

      expect(onAction).toHaveBeenCalledWith('permanent-delete', expect.objectContaining({ status: 'decommissioned' }));
    });

    it('offers Remove — not Restore or Delete permanently — on a live device', async () => {
      const user = userEvent.setup();
      const onAction = vi.fn();
      render(<DeviceActions device={onlineDevice} onAction={onAction} />);

      await user.click(screen.getByTestId('device-actions-menu'));

      expect(screen.getByTestId('device-action-remove')).toBeInTheDocument();
      expect(screen.queryByTestId('device-action-restore')).not.toBeInTheDocument();
      expect(screen.queryByTestId('device-action-permanent-delete')).not.toBeInTheDocument();

      await user.click(screen.getByTestId('device-action-remove'));
      expect(onAction).not.toHaveBeenCalled();
      // #3987: the generic "Remove Device" confirm was replaced by
      // RemoveDeviceDialog, which titles itself with the hostname.
      expect(await screen.findByText('Remove edge-01?')).toBeInTheDocument();
    });

    // #3987 items 2 + 6: Remove is no longer a bare yes/no confirm — it asks
    // what should happen to the agent and forwards the answer, so the detail
    // page's DELETE carries `uninstallAgent` exactly like the fleet list's.
    it('Remove opens the agent-choice dialog and forwards the choice to onAction', async () => {
      const user = userEvent.setup();
      const onAction = vi.fn();
      render(<DeviceActions device={onlineDevice} onAction={onAction} />);

      await user.click(screen.getByTestId('device-actions-menu'));
      await user.click(screen.getByTestId('device-action-remove'));

      expect(screen.getByTestId('remove-choice-uninstall')).toBeChecked();
      await user.click(screen.getByTestId('remove-choice-leave'));
      await user.click(screen.getByTestId('device-actions-remove-confirm'));

      expect(onAction).toHaveBeenCalledWith(
        'decommission',
        expect.objectContaining({ id: baseDevice.id }),
        { uninstallAgent: false },
      );
    });

    it('phone width: offers Restore and Delete permanently — not Remove — on a removed device', async () => {
      atPhoneWidth();
      const user = userEvent.setup();
      const onAction = vi.fn();
      render(<DeviceActions device={decommissionedDevice} onAction={onAction} />);

      await user.click(screen.getByTestId('device-actions-menu'));

      expect(screen.queryByTestId('device-action-remove')).not.toBeInTheDocument();
      expect(screen.getByTestId('device-action-restore')).toBeInTheDocument();
      expect(screen.getByTestId('device-action-permanent-delete')).toBeInTheDocument();
    });
  });
});

// #14316: maintenance is a server-side flag, not a power command, and the Power
// menu cannot open for an offline device. The record page lists it once, in
// More actions, for every device state.
describe('DeviceActions — maintenance is listed once, in More actions (#14316)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    ['online', onlineDevice],
    ['offline', offlineDevice],
  ])('lists maintenance exactly once for an %s device, and not in the Power menu', async (_name, device) => {
    const user = userEvent.setup();
    render(<DeviceActions device={device} onAction={vi.fn()} />);

    if (device.status === 'online') {
      await user.click(button(/^power$/i));
      expect(screen.queryByTestId('device-power-action-maintenance')).toBeNull();
      expect(screen.queryByRole('menuitem', { name: /maintenance/i })).toBeNull();
      await user.keyboard('{Escape}');
    }

    await user.click(screen.getByTestId('device-actions-menu'));
    expect(await screen.findAllByRole('menuitem', { name: /maintenance/i })).toHaveLength(1);
    expect(screen.getByRole('menuitem', { name: 'Start maintenance' })).toBeInTheDocument();
  });

  it('dispatches Start maintenance from More actions to the reason/duration dialog', async () => {
    const user = userEvent.setup();
    const onAction = vi.fn();
    render(<DeviceActions device={onlineDevice} onAction={onAction} />);

    await user.click(screen.getByTestId('device-actions-menu'));
    await user.click(await screen.findByRole('menuitem', { name: 'Start maintenance' }));

    expect(onAction).toHaveBeenCalledWith(
      'maintenance',
      expect.objectContaining({ id: 'device-1' }),
    );
  });

  // The Power button keeps its pre-existing `!online` gate, so a device already
  // in maintenance cannot open it; ending maintenance is in More actions.
  it('ends maintenance from More actions for a device in maintenance', async () => {
    const user = userEvent.setup();
    const onAction = vi.fn();
    render(<DeviceActions device={maintenanceDevice} onAction={onAction} />);

    expectUnavailable(button(/^power$/i));

    await user.click(screen.getByTestId('device-actions-menu'));
    await user.click(await screen.findByRole('menuitem', { name: 'End maintenance' }));

    expect(await screen.findByRole('heading', { name: 'End maintenance' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'End maintenance' }));
    expect(onAction).toHaveBeenCalledWith(
      'maintenance',
      expect.objectContaining({ id: 'device-1', status: 'maintenance' }),
    );
  });
});

describe('DeviceActions — Move to Organization entry (device move-org D5)', () => {
  beforeEach(() => { vi.clearAllMocks(); canMoveOrgMock.mockReturnValue(false); });

  it('is hidden when the caller cannot move devices between organizations', async () => {
    render(<DeviceActions device={onlineDevice} onAction={vi.fn()} />);
    await userEvent.click(screen.getByTestId('device-actions-menu'));
    expect(screen.queryByTestId('device-action-move-org')).not.toBeInTheDocument();
  });

  it('emits onAction("move-org") for a capable caller instead of opening a confirm', async () => {
    canMoveOrgMock.mockReturnValue(true);
    const onAction = vi.fn();
    render(<DeviceActions device={onlineDevice} onAction={onAction} />);
    await userEvent.click(screen.getByTestId('device-actions-menu'));
    await userEvent.click(screen.getByTestId('device-action-move-org'));
    expect(onAction).toHaveBeenCalledWith('move-org', onlineDevice);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('is offered for an offline device too — the move is a database operation, not an agent command', async () => {
    canMoveOrgMock.mockReturnValue(true);
    render(<DeviceActions device={offlineDevice} onAction={vi.fn()} />);
    await userEvent.click(screen.getByTestId('device-actions-menu'));
    expect(screen.getByTestId('device-action-move-org')).toBeEnabled();
  });
});

describe('DeviceActions — one primary, uniform height, reachable reasons (#9026)', () => {
  const headerButtons = () =>
    Array.from(document.querySelectorAll<HTMLElement>('[data-testid="device-header-actions"] button'));
  const isFilled = (el: HTMLElement) => /(^|\s)bg-primary(\s|$)/.test(el.className);
  const filled = () => headerButtons().filter(isFilled);

  it('online: Run Script is the only filled primary', () => {
    render(<DeviceActions device={onlineDevice} />);
    expect(filled()).toHaveLength(1);
    expect(filled()[0]).toHaveTextContent(/run script/i);
  });

  it('offline: Wake is the only filled primary and the disabled Run Script drops to outline', () => {
    render(<DeviceActions device={offlineDevice} />);
    expect(filled()).toHaveLength(1);
    expect(filled()[0]).toHaveTextContent(/^wake$/i);
    const runScript = button(/run script/i);
    expect(isFilled(runScript)).toBe(false);
    expect(runScript.className).toMatch(/(^|\s)border(\s|$)/);
  });

  it('every header button is h-9', () => {
    render(<DeviceActions device={offlineDevice} />);
    const buttons = headerButtons();
    expect(buttons.length).toBeGreaterThanOrEqual(4);
    for (const el of buttons) expect(el.className).toMatch(/(^|\s)h-9(\s|$)/);
  });

  it('keeps a disabled header button focusable with its reason wired through aria-describedby', () => {
    render(<DeviceActions device={offlineDevice} />);
    for (const name of [/remote tools/i, /^power$/i, /^connect desktop/i]) {
      const el = button(name);
      expect(el).not.toHaveAttribute('disabled');
      expect(el).toHaveAttribute('aria-disabled', 'true');
      const describedBy = el.getAttribute('aria-describedby');
      expect(describedBy).toBeTruthy();
      expect(document.getElementById(describedBy!)).toHaveTextContent('Device is offline');
    }
  });

  it('at md and up an offline device shows all six header buttons', () => {
    render(<DeviceActions device={offlineDevice} />);
    expect(headerButtons()).toHaveLength(6);
  });

  it('swallows activation of an aria-disabled Run Script', async () => {
    const onAction = vi.fn();
    render(<DeviceActions device={{ ...offlineDevice, status: 'decommissioned' }} onAction={onAction} />);
    await userEvent.click(button(/run script/i));
    expect(onAction).not.toHaveBeenCalled();
  });
});

describe('DeviceActions — menu placement and labels (#9030)', () => {
  it('portals the "…" menu below its trigger, never wider than the screen', async () => {
    render(<DeviceActions device={onlineDevice} />);
    await userEvent.click(screen.getByTestId('device-actions-menu'));
    const menu = screen.getByRole('menu');
    expect(screen.getByTestId('device-header-actions').contains(menu)).toBe(false);
    expect(menu.parentElement).toBe(document.body);
    expect(menu.style.position).toBe('fixed');
    expect(menu.className).toContain('max-w-[min(28rem,calc(100vw-1rem))]');
  });

  it('keeps the portalled menu open when an item is pressed, and closes on an outside press', async () => {
    const onAction = vi.fn();
    render(<DeviceActions device={onlineDevice} onAction={onAction} />);
    await userEvent.click(screen.getByTestId('device-actions-menu'));
    const menuBefore = screen.getByRole('menu');
    // A press inside the portalled popup is not an outside press.
    fireEvent.mouseDown(screen.getByRole('menuitem', { name: /deploy software/i }));
    expect(screen.getByRole('menu')).toBe(menuBefore);
    await userEvent.click(screen.getByRole('menuitem', { name: /deploy software/i }));
    expect(onAction).toHaveBeenCalledWith('deploy-software', onlineDevice);
    await userEvent.click(screen.getByTestId('device-actions-menu'));
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('Tab from a portalled menu item closes it and hands focus back to the trigger', async () => {
    render(<DeviceActions device={onlineDevice} />);
    const trigger = screen.getByTestId('device-actions-menu');
    await userEvent.click(trigger);
    fireEvent.keyDown(screen.getAllByRole('menuitem')[0]!, { key: 'Tab' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('says Connect Desktop opens a new window', () => {
    render(<DeviceActions device={onlineDevice} />);
    expect(screen.getByRole('button', { name: /connect desktop/i })).toHaveAccessibleName(
      /opens in a new window/i,
    );
  });

  it('gives Refresh a short visible description instead of a long hover-only title', async () => {
    render(<DeviceActions device={onlineDevice} />);
    await userEvent.click(screen.getByTestId('device-actions-menu'));
    const refresh = screen.getByRole('menuitem', { name: /refresh/i });
    expect(refresh).not.toHaveAttribute('title');
    expect(refresh).toHaveTextContent('Collect fresh inventory now');
  });
});

describe('DeviceActions — phone width (#9028)', () => {
  beforeEach(atPhoneWidth);
  const headerButtons = () =>
    Array.from(
      document.querySelectorAll<HTMLElement>('[data-testid="device-header-actions"] button'),
    );

  it('online: one primary (Run Script) plus an Actions button — nothing else in the row', () => {
    render(<DeviceActions device={onlineDevice} />);
    const buttons = headerButtons();
    expect(buttons.map((b) => b.textContent?.trim())).toEqual(['Run script', 'Actions']);
    expect(buttons[0]!.className).toMatch(/(^|\s)bg-primary(\s|$)/);
    expect(screen.getByTestId('device-actions-menu')).toHaveAttribute('aria-haspopup', 'menu');
  });

  it('offline: Wake is the primary; More actions lists every other action with the same disabled reasons', async () => {
    render(<DeviceActions device={offlineDevice} />);
    expect(headerButtons().map((b) => b.textContent?.trim())).toEqual(['Wake', 'Actions']);
    await userEvent.click(screen.getByTestId('device-actions-menu'));
    const menu = screen.getByRole('menu');
    const runScript = screen.getByRole('menuitem', { name: /run script when online/i });
    expect(menu.contains(runScript)).toBe(true);
    expect(runScript).not.toHaveAttribute('aria-disabled');
    const reboot = screen.getByRole('menuitem', { name: /^reboot\s*device is offline$/i });
    expect(reboot).toHaveAttribute('aria-disabled', 'true');
    for (const name of [/connect desktop/i, /remote tools/i, /^reboot/i, /shut ?down/i, /edit details/i, /remove/i]) {
      expect(screen.getAllByRole('menuitem', { name }).length).toBeGreaterThan(0);
    }
  });

  it('an unavailable primary shows its reason as visible text (no hover on touch)', () => {
    render(<DeviceActions device={{ ...baseDevice, status: 'decommissioned' }} />);
    expect(headerButtons().map((b) => b.textContent?.trim())).toEqual(['Run script', 'Actions']);
    expect(screen.getByTestId('device-phone-primary-reason')).toHaveTextContent('Device is removed');
  });

  it('shows no reason line when the primary is available', () => {
    render(<DeviceActions device={onlineDevice} />);
    expect(screen.queryByTestId('device-phone-primary-reason')).toBeNull();
  });

  it('items run their action when enabled and do nothing when disabled', async () => {
    const onAction = vi.fn();
    const { unmount } = render(<DeviceActions device={onlineDevice} onAction={onAction} />);
    await userEvent.click(screen.getByTestId('device-actions-menu'));
    await userEvent.click(screen.getByRole('menuitem', { name: /remote tools/i }));
    expect(onAction).toHaveBeenCalledWith('remote-tools', onlineDevice);
    expect(screen.queryByRole('menu')).toBeNull();
    // Reboot confirms first, from the menu at phone width too.
    await userEvent.click(screen.getByTestId('device-actions-menu'));
    await userEvent.click(screen.getByRole('menuitem', { name: /^reboot$/i }));
    expect(screen.getByRole('heading', { name: /reboot/i })).toBeInTheDocument();
    unmount();

    onAction.mockClear();
    render(<DeviceActions device={offlineDevice} onAction={onAction} />);
    await userEvent.click(screen.getByTestId('device-actions-menu'));
    await userEvent.click(screen.getByRole('menuitem', { name: /^refresh\s*device is offline$/i }));
    expect(onAction).not.toHaveBeenCalled();
    expect(screen.getByRole('menu')).toBeInTheDocument();
  });

  it('the menu closes on Escape and returns focus to the Actions button', async () => {
    render(<DeviceActions device={onlineDevice} />);
    const trigger = screen.getByTestId('device-actions-menu');
    await userEvent.click(trigger);
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });
});

// #7215: write actions are now gated on the caller's permissions. These suites
// exercise the actions themselves, so grant everything; the role-aware
// behaviour is covered in the *.permissions.test.tsx suites.
vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: () => true }),
  hasPermission: () => true,
}));

// #10838 W02 — the server decides whether Wake shows (`wakeAvailability`);
// the client only honours an explicit `show: false`.
describe('DeviceActions — wake availability gating (#10838)', () => {
  const hidden = { show: false, mode: 'verified', state: 'not_configured', testWakeAllowed: false, flaggedTimeouts: false } as const;
  const noPolicy = { show: true, mode: 'none', state: 'no_data', testWakeAllowed: false, flaggedTimeouts: false } as const;
  const wakeButtons = () => screen.queryAllByRole('button', { name: /^wake$/i })
    .concat(screen.queryAllByRole('menuitem', { name: /^wake$/i }));

  it('shows Wake for an offline device with no policy (mode none, show true)', () => {
    render(<DeviceActions device={{ ...offlineDevice, wakeAvailability: noPolicy }} />);
    expect(wakeButtons().length).toBeGreaterThan(0);
  });

  it('shows Wake when the API predates wakeAvailability (field absent)', () => {
    render(<DeviceActions device={offlineDevice} />);
    expect(wakeButtons().length).toBeGreaterThan(0);
  });

  it('hides Wake from the action bar when show is false', () => {
    render(<DeviceActions device={{ ...offlineDevice, wakeAvailability: hidden }} />);
    expect(wakeButtons()).toHaveLength(0);
  });

  it('hides Wake from the overflow menu when show is false', async () => {
    render(<DeviceActions device={{ ...offlineDevice, wakeAvailability: hidden }} />);
    await userEvent.click(screen.getByTestId('device-actions-menu'));
    expect(wakeButtons()).toHaveLength(0);
  });

  it('hides Wake at phone width when show is false: not the primary, not in the menu', async () => {
    atPhoneWidth();
    render(<DeviceActions device={{ ...offlineDevice, wakeAvailability: hidden }} />);
    await userEvent.click(screen.getByTestId('device-actions-menu'));
    expect(screen.getByRole('menuitem', { name: /^reboot\s*device is offline$/i })).toBeInTheDocument(); // the menu is open
    expect(wakeButtons()).toHaveLength(0);
  });

  it('shows no WOL prompt or warning text on the device header', () => {
    const { container } = render(<DeviceActions device={{ ...offlineDevice, wakeAvailability: hidden }} />);
    expect(container.textContent ?? '').not.toMatch(/wake-on-lan|wake on lan|wol/i);
  });
});

// The overflow item that opened the retired Device Settings modal now emits
// "edit-details" (DeviceDetailPage reveals the Details tab). The pages are
// tested by firing that string from stubs, so pin that the real menu emits it.
describe('DeviceActions — "Edit details" in the overflow menu', () => {
  it('emits edit-details with the device', async () => {
    const user = userEvent.setup();
    const onAction = vi.fn();
    render(<DeviceActions device={onlineDevice} onAction={onAction} />);

    await user.click(screen.getByTestId('device-actions-menu'));
    await user.click(screen.getByRole('menuitem', { name: /^edit details$/i }));

    expect(onAction).toHaveBeenCalledTimes(1);
    expect(onAction).toHaveBeenCalledWith('edit-details', onlineDevice);
  });
});

// #13204: Reboot and Reboot to Safe Mode carry the "Don't suspend BitLocker
// this time" box on a Windows device. Ticked, the page handler gets
// `bitLockerChoice: 'none'`; unticked, the call keeps its old two-argument
// shape. The box starts unticked every time the dialog opens.
describe('DeviceActions — "Don\'t suspend BitLocker this time" (#13204)', () => {
  const macDevice: Device = { ...onlineDevice, os: 'macos' };
  const box = () => screen.queryByTestId('restart-bitlocker-none') as HTMLInputElement | null;

  async function openPower(user: ReturnType<typeof userEvent.setup>, item: RegExp) {
    await user.click(button(/^power$/i));
    await user.click(screen.getByRole('menuitem', { name: item }));
  }

  it.each([
    [/^reboot$/i, 'Reboot', 'reboot'],
    [/^reboot in safe mode$/i, 'Reboot to Safe Mode', 'reboot_safe_mode'],
  ])('a Windows %s shows the box unticked and sends bitLockerChoice none when ticked', async (item, confirmLabel, action) => {
    const user = userEvent.setup();
    const onAction = vi.fn();
    render(<DeviceActions device={onlineDevice} onAction={onAction} />);

    await openPower(user, item);
    expect(box()).not.toBeNull();
    expect(box()!.checked).toBe(false);
    await user.click(box()!);
    await user.click(screen.getByRole('button', { name: confirmLabel }));

    expect(onAction).toHaveBeenCalledTimes(1);
    expect(onAction).toHaveBeenCalledWith(action, onlineDevice, { bitLockerChoice: 'none' });
  });

  it('unticked, Reboot is sent without any option', async () => {
    const user = userEvent.setup();
    const onAction = vi.fn();
    render(<DeviceActions device={onlineDevice} onAction={onAction} />);

    await openPower(user, /^reboot$/i);
    await user.click(screen.getByRole('button', { name: 'Reboot' }));

    expect(onAction).toHaveBeenCalledTimes(1);
    expect(onAction.mock.calls[0]).toEqual(['reboot', onlineDevice]);
  });

  it('reopening after a ticked confirm starts unticked again', async () => {
    const user = userEvent.setup();
    const onAction = vi.fn();
    render(<DeviceActions device={onlineDevice} onAction={onAction} />);

    await openPower(user, /^reboot$/i);
    await user.click(box()!);
    await user.click(screen.getByRole('button', { name: 'Reboot' }));
    expect(screen.queryByRole('button', { name: 'Reboot' })).toBeNull();

    await openPower(user, /^reboot$/i);
    expect(box()!.checked).toBe(false);
    await user.click(screen.getByRole('button', { name: 'Reboot' }));
    expect(onAction.mock.calls[1]).toEqual(['reboot', onlineDevice]);
  });

  it('a ticked box that was cancelled is unticked when the dialog opens again', async () => {
    const user = userEvent.setup();
    render(<DeviceActions device={onlineDevice} onAction={vi.fn()} />);

    await openPower(user, /^reboot$/i);
    await user.click(box()!);
    await user.click(screen.getByRole('button', { name: /cancel/i }));
    expect(box()).toBeNull();

    await openPower(user, /^reboot$/i);
    expect(box()!.checked).toBe(false);
  });

  it('a ticked Reboot does not carry into Shutdown, which has no box', async () => {
    const user = userEvent.setup();
    const onAction = vi.fn();
    render(<DeviceActions device={onlineDevice} onAction={onAction} />);

    await openPower(user, /^reboot$/i);
    await user.click(box()!);
    await user.click(screen.getByRole('button', { name: /cancel/i }));

    await openPower(user, /^shut ?down$/i);
    expect(box()).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Shut down' }));
    expect(onAction.mock.calls[0]).toEqual(['shutdown', onlineDevice]);
  });

  it('a macOS device gets no box and Reboot is sent without the option', async () => {
    const user = userEvent.setup();
    const onAction = vi.fn();
    render(<DeviceActions device={macDevice} onAction={onAction} />);

    await openPower(user, /^reboot$/i);
    expect(box()).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Reboot' }));
    expect(onAction.mock.calls[0]).toEqual(['reboot', macDevice]);
  });

  it('the menu at phone width carries the same box', async () => {
    atPhoneWidth();
    const user = userEvent.setup();
    const onAction = vi.fn();
    render(<DeviceActions device={onlineDevice} onAction={onAction} />);

    await user.click(screen.getByTestId('device-actions-menu'));
    await user.click(screen.getByRole('menuitem', { name: /^reboot$/i }));
    expect(box()!.checked).toBe(false);
    await user.click(box()!);
    await user.click(screen.getByRole('button', { name: 'Reboot' }));
    expect(onAction).toHaveBeenCalledWith('reboot', onlineDevice, { bitLockerChoice: 'none' });
  });
});

describe('DeviceActions — one menu on every screen (#14902)', () => {
  it('at phone width the primary stays a button and the rest is in More', async () => {
    atPhoneWidth();
    render(<DeviceActions device={onlineDevice} />);
    const row = [...document.querySelectorAll('[data-testid="device-header-actions"] button')];
    expect(row.map((el) => el.getAttribute('data-device-action') ?? el.getAttribute('data-testid'))).toEqual(['run-script', 'device-actions-menu']);
    await userEvent.click(screen.getByTestId('device-actions-menu'));
    const ids = screen.getAllByRole('menuitem').map((el) => el.getAttribute('data-device-action'));
    expect(ids).toEqual(expect.arrayContaining(['connect-desktop', 'remote-tools', 'reboot', 'force-reboot', 'shutdown', 'decommission']));
    expect(ids).not.toContain('run-script');
  });
});
