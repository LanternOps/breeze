import '@/lib/i18n';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const { fetchMock, gate, navigateToMock, partnerState, session } = vi.hoisted(() => ({
  fetchMock: vi.fn(),
  gate: { enabled: true, loaded: true },
  navigateToMock: vi.fn(async () => 'client'),
  partnerState: { current: { status: 'ready', partnerId: null } as { status: string; partnerId?: string | null } },
  session: {
    canManagePartnerWide: undefined as boolean | undefined,
    permissions: undefined as Array<{ resource: string; action: string }> | undefined,
  },
}));

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: fetchMock,
  // Read when the org store loads (the shared list's organization scope).
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (select: (s: { user: { mfaEnabled: boolean; hasPassword: boolean; canManagePartnerWide?: boolean; permissions?: unknown } }) => unknown) =>
    select({ user: { mfaEnabled: false, hasPassword: true, canManagePartnerWide: session.canManagePartnerWide, permissions: session.permissions } }),
}));
// Which partner the routes act on: partner scope (null) unless a test says otherwise.
vi.mock('../../lib/preAssignmentPartner', () => ({ usePreAssignmentPartner: () => partnerState.current }));
vi.mock('../shared/OrgRequiredState', () => ({
  OrgRequiredState: ({ description }: { description?: string }) => <div data-testid="org-required-stub">{description}</div>,
}));
// The page exists only while the platform enrollment flag (runtime /config) is on.
vi.mock('../../stores/featuresStore', () => ({ usePreAssignmentGate: () => gate }));
vi.mock('../../lib/navigation', () => ({ navigateTo: navigateToMock }));
// This file covers the page's own table (`device_list_v2` off); the shared list
// is in UnassignedDevicesPage.list.test.tsx.
vi.mock('./list/useDeviceListPreview', () => ({ useDeviceListPreview: () => ({ available: false, settled: true }) }));
vi.mock('./AssignParkedDeviceDialog', () => ({
  default: (props: { devices: Array<{ id: string }>; partnerId?: string | null; fullAdmin?: boolean; onCompleted: () => void; onClose: () => void }) => (
    <div data-testid="dialog-stub" data-full-admin={String(props.fullAdmin)}>
      <span data-testid="dialog-devices">{props.devices.map((d) => d.id).join(',')}</span>
      <span data-testid="dialog-partner">{props.partnerId ?? ''}</span>
      <button type="button" data-testid="dialog-complete" onClick={props.onCompleted}>complete</button>
      <button type="button" data-testid="dialog-close" onClick={props.onClose}>close</button>
    </div>
  ),
}));

vi.mock('./deployKeys/DeployKeysPanel', () => ({
  default: (props: { partnerId?: string | null }) => <div data-testid="deploy-keys-panel-stub">{props.partnerId ?? ''}</div>,
}));

import UnassignedDevicesPage from './UnassignedDevicesPage';

const row = (id: string, hostname: string) => ({
  id,
  hostname,
  osType: 'windows',
  osVersion: '11',
  agentVersion: '1.0.0',
  status: 'online',
  serialNumber: `SER-${id}`,
  manufacturer: 'Dell',
  model: 'XPS',
  primaryMacAddress: null,
  parkedAt: '2026-09-27T10:00:00.000Z',
  lastSeenAt: null,
  deployKeyName: 'Spring rollout',
});

const list = (devices: unknown[], access?: { fullAdmin: boolean; technicianAccess: boolean }) => new Response(JSON.stringify({ devices, ...(access ? { access } : {}) }), {
  status: 200,
  headers: { 'Content-Type': 'application/json' },
});

beforeEach(() => {
  session.canManagePartnerWide = undefined;
  session.permissions = undefined;
  fetchMock.mockReset();
  navigateToMock.mockClear();
  gate.enabled = true;
  partnerState.current = { status: 'ready', partnerId: null };
  gate.loaded = true;
  window.history.replaceState(null, '', '/devices/unassigned');
});
afterEach(() => {
  window.history.replaceState(null, '', '/devices/unassigned');
});

describe('UnassignedDevicesPage — platform enrollment flag', () => {
  it('with the flag off, renders nothing, reads nothing and sends the user to the device list', async () => {
    gate.enabled = false;
    const { container } = render(<UnassignedDevicesPage />);
    await waitFor(() => expect(navigateToMock).toHaveBeenCalledWith('/devices', { replace: true }));
    expect(container.querySelector('[data-testid="unassigned-devices-page"]')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('renders nothing and does not redirect while the flag is still unknown', () => {
    gate.enabled = false;
    gate.loaded = false;
    const { container } = render(<UnassignedDevicesPage />);
    expect(container.querySelector('[data-testid="unassigned-devices-page"]')).toBeNull();
    expect(navigateToMock).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('UnassignedDevicesPage', () => {
  it('shows the empty state when nothing is waiting', async () => {
    fetchMock.mockResolvedValue(list([]));
    render(<UnassignedDevicesPage />);
    await waitFor(() => expect(screen.getByTestId('parked-devices-empty')).toBeTruthy());
    expect(fetchMock).toHaveBeenCalledWith('/pre-assignment/devices');
  });

  it('lists parked devices and labels their identity as device-reported', async () => {
    fetchMock.mockResolvedValue(list([row('d1', 'LAPTOP-1'), row('d2', 'LAPTOP-2')]));
    render(<UnassignedDevicesPage />);
    await waitFor(() => expect(screen.getByTestId('parked-device-row-d1')).toBeTruthy());
    expect(screen.getByTestId('parked-device-row-d2').textContent).toContain('LAPTOP-2');
    expect(screen.getByTestId('parked-device-row-d1').textContent).toContain('Spring rollout');
    expect(screen.getByTestId('parked-devices-reported-caption').textContent).toMatch(/not verified/i);
  });

  it('shows the API error when the list fails for a non-permission reason', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ error: 'Managing partner-wide state requires full partner org access' }), { status: 500 }));
    render(<UnassignedDevicesPage />);
    await waitFor(() => expect(screen.getByTestId('parked-devices-error').textContent).toMatch(/full partner org access/));
  });

  it('Assign puts the device in the URL hash and opens the dialog for it; closing clears it', async () => {
    const user = userEvent.setup();
    fetchMock.mockResolvedValue(list([row('d1', 'LAPTOP-1')]));
    render(<UnassignedDevicesPage />);
    await waitFor(() => expect(screen.getByTestId('parked-device-assign-d1')).toBeTruthy());
    await user.click(screen.getByTestId('parked-device-assign-d1'));
    expect(window.location.hash).toBe('#d1');
    expect(screen.getByTestId('dialog-devices').textContent).toBe('d1');
    await user.click(screen.getByTestId('dialog-close'));
    expect(window.location.hash).toBe('');
    expect(screen.queryByTestId('dialog-stub')).toBeNull();
  });

  it('opens the dialog for a device named in the hash on load', async () => {
    window.history.replaceState(null, '', '/devices/unassigned#d2');
    fetchMock.mockResolvedValue(list([row('d1', 'LAPTOP-1'), row('d2', 'LAPTOP-2')]));
    render(<UnassignedDevicesPage />);
    await waitFor(() => expect(screen.getByTestId('dialog-devices').textContent).toBe('d2'));
  });

  it('opens the dialog for a device named in the hash ahead of other keys', async () => {
    window.history.replaceState(null, '', '/devices/unassigned#d2&size=25');
    fetchMock.mockResolvedValue(list([row('d1', 'LAPTOP-1'), row('d2', 'LAPTOP-2')]));
    render(<UnassignedDevicesPage />);
    await waitFor(() => expect(screen.getByTestId('dialog-devices').textContent).toBe('d2'));
  });

  it('bulk assign needs two selected devices and passes exactly the selection', async () => {
    const user = userEvent.setup();
    fetchMock.mockResolvedValue(list([row('d1', 'A'), row('d2', 'B'), row('d3', 'C')]));
    render(<UnassignedDevicesPage />);
    await waitFor(() => expect(screen.getByTestId('parked-device-select-d1')).toBeTruthy());
    const bulk = screen.getByTestId('parked-devices-bulk-assign') as HTMLButtonElement;
    expect(bulk.disabled).toBe(true);
    await user.click(screen.getByTestId('parked-device-select-d1'));
    expect(bulk.disabled).toBe(true);
    await user.click(screen.getByTestId('parked-device-select-d3'));
    expect(bulk.disabled).toBe(false);
    await user.click(bulk);
    expect(screen.getByTestId('dialog-devices').textContent).toBe('d1,d3');
  });

  it('reloads the list after an assignment completes', async () => {
    const user = userEvent.setup();
    fetchMock.mockResolvedValueOnce(list([row('d1', 'A')])).mockResolvedValueOnce(list([]));
    render(<UnassignedDevicesPage />);
    await waitFor(() => expect(screen.getByTestId('parked-device-assign-d1')).toBeTruthy());
    await user.click(screen.getByTestId('parked-device-assign-d1'));
    await user.click(screen.getByTestId('dialog-complete'));
    await waitFor(() => expect(screen.getByTestId('parked-devices-empty')).toBeTruthy());
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('caps a selection at 50 devices, the largest batch the server accepts', async () => {
    const user = userEvent.setup();
    const rows = Array.from({ length: 51 }, (_, i) => row(`d${i}`, `HOST-${i}`));
    fetchMock.mockResolvedValue(list(rows));
    render(<UnassignedDevicesPage />);
    await waitFor(() => expect(screen.getByTestId('parked-devices-select-all')).toBeTruthy());
    await user.click(screen.getByTestId('parked-devices-select-all'));
    expect(screen.getByTestId('parked-devices-bulk-assign').textContent).toContain('50');
    const last = screen.getByTestId('parked-device-select-d50') as HTMLInputElement;
    expect(last.checked).toBe(false);
    expect(last.disabled).toBe(true);
    expect(screen.getByTestId('parked-devices-selection-cap')).toBeTruthy();
  });

  it('renders AccessDenied instead of the page chrome on a 403', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ error: 'Permission denied' }), { status: 403 }));
    render(<UnassignedDevicesPage />);
    await waitFor(() => expect(screen.getByTestId('unassigned-devices-denied')).toBeTruthy());
    expect(screen.queryByTestId('unassigned-devices-page')).toBeNull();
    expect(screen.queryByTestId('parked-devices-error')).toBeNull();
    expect(screen.queryByText('Permission denied')).toBeNull();
    expect(screen.queryByText(/devices:write/)).toBeNull();
  });

  // #14488 review: a technician whose role lacks devices:write (the built-in
  // Partner Technician) is told what the holding area needs.
  it('on a 403 for a technician without devices:write, names the role the holding area needs', async () => {
    session.canManagePartnerWide = false;
    session.permissions = [{ resource: 'devices', action: 'read' }, { resource: 'devices', action: 'execute' }];
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ error: 'Permission denied' }), { status: 403 }));
    render(<UnassignedDevicesPage />);
    await waitFor(() => expect(screen.getByTestId('unassigned-devices-denied')).toBeTruthy());
    expect(screen.getByTestId('unassigned-devices-denied').textContent).toMatch(/devices:write.*devices:delete/);
  });

  it('a technician who has devices:write keeps the generic refusal (the switch is off)', async () => {
    session.canManagePartnerWide = false;
    session.permissions = [{ resource: 'devices', action: 'write' }];
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ error: 'Permission denied' }), { status: 403 }));
    render(<UnassignedDevicesPage />);
    await waitFor(() => expect(screen.getByTestId('unassigned-devices-denied')).toBeTruthy());
    expect(screen.queryByText(/devices:write/)).toBeNull();
  });

  // #13250 review: every holding-area route is requireMfa()-gated; a session
  // without MFA is told how to get one, not that it lacks permission.
  it('on a 403 MFA_REQUIRED, says how to sign in with MFA instead of AccessDenied', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ error: 'MFA required', code: 'MFA_REQUIRED' }), { status: 403 }));
    render(<UnassignedDevicesPage />);
    await waitFor(() => expect(screen.getByTestId('unassigned-devices-denied-mfa')).toBeTruthy());
    expect(screen.queryByTestId('unassigned-devices-denied')).toBeNull();
    expect(screen.getByTestId('unassigned-devices-denied-mfa-setup').getAttribute('href')).toBe('/settings/profile');
  });
});

// #13250 review: a system-scope caller must name the partner (`?partnerId=`).
describe('UnassignedDevicesPage — system scope', () => {
  const PARTNER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

  it('lists, assigns and opens the key tab for the partner of the current context', async () => {
    const user = userEvent.setup();
    partnerState.current = { status: 'ready', partnerId: PARTNER };
    fetchMock.mockResolvedValue(list([row('d1', 'LAPTOP-1')]));
    render(<UnassignedDevicesPage />);
    await waitFor(() => expect(screen.getByTestId('parked-device-assign-d1')).toBeTruthy());
    expect(fetchMock).toHaveBeenCalledWith(`/pre-assignment/devices?partnerId=${PARTNER}`);
    await user.click(screen.getByTestId('parked-device-assign-d1'));
    expect(screen.getByTestId('dialog-partner').textContent).toBe(PARTNER);
    await user.click(screen.getByTestId('dialog-close'));
    await user.click(await screen.findByTestId('unassigned-tab-more'));
    await user.click(await screen.findByTestId('unassigned-tab-deploy-keys'));
    expect(screen.getByTestId('deploy-keys-panel-stub').textContent).toBe(PARTNER);
  });

  it('asks for an organization, and sends nothing, when no partner is in context', async () => {
    partnerState.current = { status: 'needsOrg' };
    render(<UnassignedDevicesPage />);
    expect(screen.getByTestId('org-required-stub').textContent).toMatch(/belongs to one partner/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('waits for the token before the first request', () => {
    partnerState.current = { status: 'pending' };
    render(<UnassignedDevicesPage />);
    expect(screen.getByTestId('unassigned-devices-pending')).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('UnassignedDevicesPage — tabs (#8318 wave D-2)', () => {
  it('opens on the waiting devices; the deploy-key tab puts #deploy-keys in the URL and back clears it', async () => {
    const user = userEvent.setup();
    fetchMock.mockResolvedValue(list([row('d1', 'LAPTOP-1')]));
    render(<UnassignedDevicesPage />);
    await waitFor(() => expect(screen.getByTestId('parked-device-row-d1')).toBeTruthy());
    expect(screen.queryByTestId('deploy-keys-panel-stub')).toBeNull();

    // jsdom reports 0 for offsetWidth, so OverflowTabs collapses every tab but
    // the first into "More" (as in AuditBaselinesPage.test.tsx).
    await user.click(await screen.findByTestId('unassigned-tab-more'));
    await user.click(await screen.findByTestId('unassigned-tab-deploy-keys'));
    expect(window.location.hash).toBe('#deploy-keys');
    expect(screen.getByTestId('deploy-keys-panel-stub')).toBeTruthy();
    expect(screen.queryByTestId('parked-device-row-d1')).toBeNull();
    expect(screen.queryByTestId('dialog-stub')).toBeNull();

    await user.click(await screen.findByTestId('unassigned-tab-devices'));
    expect(window.location.hash).toBe('');
    expect(screen.getByTestId('parked-device-row-d1')).toBeTruthy();
  });

  it('a #deploy-keys link (the alert notifications) lands on the key tab and opens no device', async () => {
    window.history.replaceState(null, '', '/devices/unassigned#deploy-keys');
    fetchMock.mockResolvedValue(list([row('d1', 'LAPTOP-1')]));
    render(<UnassignedDevicesPage />);
    await waitFor(() => expect(screen.getByTestId('deploy-keys-panel-stub')).toBeTruthy());
    expect(screen.queryByTestId('dialog-stub')).toBeNull();
  });
});

// #14488 review: the key tab is where the deploy-key switch lives, so a full
// partner admin must reach it whether or not the device list loads.
describe('UnassignedDevicesPage — the key tab does not depend on the list', () => {
  const failed = () => new Response(JSON.stringify({ error: 'boom' }), { status: 500, headers: { 'Content-Type': 'application/json' } });

  it('a full admin keeps the tab and #deploy-keys when the list read fails (500 or network)', async () => {
    session.canManagePartnerWide = true;
    for (const answer of [() => Promise.resolve(failed()), () => Promise.reject(new TypeError('Failed to fetch'))]) {
      fetchMock.mockReset();
      fetchMock.mockImplementation(answer);
      // The tab from the device list...
      window.history.replaceState(null, '', '/devices/unassigned');
      const first = render(<UnassignedDevicesPage />);
      await waitFor(() => expect(screen.getByTestId('parked-devices-error')).toBeTruthy());
      // jsdom measures no width, so the key tab sits behind "More".
      expect(screen.getByTestId('unassigned-tab-more')).toBeTruthy();
      first.unmount();
      // ...and a #deploy-keys link.
      window.history.replaceState(null, '', '/devices/unassigned#deploy-keys');
      const second = render(<UnassignedDevicesPage />);
      await waitFor(() => expect(screen.getByTestId('deploy-keys-panel-stub')).toBeTruthy());
      second.unmount();
    }
  });

  it('without the partner-wide right, a failed list shows no key tab', async () => {
    session.canManagePartnerWide = false;
    fetchMock.mockResolvedValue(failed());
    window.history.replaceState(null, '', '/devices/unassigned#deploy-keys');
    render(<UnassignedDevicesPage />);
    await waitFor(() => expect(screen.getByTestId('parked-devices-error')).toBeTruthy());
    expect(screen.queryByTestId('unassigned-tab-more')).toBeNull();
    expect(screen.queryByTestId('unassigned-tab-deploy-keys')).toBeNull();
    expect(screen.queryByTestId('deploy-keys-panel-stub')).toBeNull();
  });

  it('the list\'s answer wins once it arrives', async () => {
    session.canManagePartnerWide = true;
    fetchMock.mockResolvedValue(list([row('d1', 'LAPTOP-1')], { fullAdmin: false, technicianAccess: true }));
    render(<UnassignedDevicesPage />);
    await waitFor(() => expect(screen.getByTestId('parked-device-row-d1')).toBeTruthy());
    expect(screen.queryByTestId('unassigned-tab-more')).toBeNull();
    expect(screen.queryByTestId('unassigned-tab-deploy-keys')).toBeNull();
  });
});

// #8318 §9 (wave H): a technician limited to selected orgs, with the
// partner's technician triage on, sees the waiting devices only.
describe('UnassignedDevicesPage — technician triage (#8318 wave H)', () => {
  const TECHNICIAN = { fullAdmin: false, technicianAccess: true };

  it('shows the device list without the deploy-key tab, with the technician wording', async () => {
    fetchMock.mockResolvedValue(list([row('d1', 'LAPTOP-1')], TECHNICIAN));
    render(<UnassignedDevicesPage />);
    await waitFor(() => expect(screen.getByTestId('parked-device-row-d1')).toBeTruthy());
    expect(screen.queryByTestId('unassigned-tab-deploy-keys')).toBeNull();
    expect(screen.queryByTestId('unassigned-tab-more')).toBeNull();
    expect(screen.getByTestId('unassigned-devices-description').textContent).toContain('organizations you manage');
  });

  it('a #deploy-keys link stays on the device list for a technician', async () => {
    window.history.replaceState(null, '', '/devices/unassigned#deploy-keys');
    fetchMock.mockResolvedValue(list([row('d1', 'LAPTOP-1')], TECHNICIAN));
    render(<UnassignedDevicesPage />);
    await waitFor(() => expect(screen.getByTestId('parked-device-row-d1')).toBeTruthy());
    expect(screen.queryByTestId('deploy-keys-panel-stub')).toBeNull();
    expect(screen.queryByTestId('dialog-stub')).toBeNull();
  });

  it('opens the assign dialog as a technician, and as a full admin for a full admin', async () => {
    const user = userEvent.setup();
    fetchMock.mockResolvedValue(list([row('d1', 'LAPTOP-1')], TECHNICIAN));
    const view = render(<UnassignedDevicesPage />);
    await user.click(await screen.findByTestId('parked-device-assign-d1'));
    expect(screen.getByTestId('dialog-stub').getAttribute('data-full-admin')).toBe('false');
    view.unmount();
    window.history.replaceState(null, '', '/devices/unassigned');

    fetchMock.mockResolvedValue(list([row('d1', 'LAPTOP-1')], { fullAdmin: true, technicianAccess: false }));
    render(<UnassignedDevicesPage />);
    await user.click(await screen.findByTestId('parked-device-assign-d1'));
    expect(screen.getByTestId('dialog-stub').getAttribute('data-full-admin')).toBe('true');
  });
});


it('writes the time a device began to wait the German way when the console is German', async () => {
  localStorage.setItem('breeze.locale', 'de-DE');
  try {
    fetchMock.mockResolvedValue(list([row('d-1', 'PC-1')]));
    render(<UnassignedDevicesPage />);
    await screen.findByText('PC-1');
    expect(screen.getByText(/^27\.9\.2026, \d{2}:\d{2}:\d{2}$/)).toBeInTheDocument();
  } finally {
    localStorage.clear();
  }
});
