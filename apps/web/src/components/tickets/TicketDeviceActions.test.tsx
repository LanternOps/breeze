import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The device and the alerts of a ticket can be acted on where they are shown.
 * The menu, its dialogs and the alert functions are the real ones: the tests
 * look at the requests.
 */
const showToast = vi.hoisted(() => vi.fn());
vi.mock('../shared/Toast', () => ({ showToast }));
const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', () => ({
  fetchWithAuth,
  registerOrgIdProvider: vi.fn(),
  handleSessionExpired: vi.fn(),
  useAuthStore: Object.assign((select: (s: object) => unknown) => select({ tokens: null, user: undefined }), { subscribe: vi.fn(), getState: () => ({ tokens: null, user: undefined, sessionGeneration: 1 }) }),
}));
const denied = vi.hoisted(() => new Set<string>());
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: (r: string, a: string) => !denied.has(`${r}:${a}`) }) }));
const navigateTo = vi.hoisted(() => vi.fn());
vi.mock('@/lib/navigation', () => ({ navigateTo }));
vi.mock('./TicketRequesterBlock', () => ({ default: () => null }));
vi.mock('./SlaTimers', () => ({ SlaTimers: () => null }));
vi.mock('./TicketChecklistCard', () => ({ default: () => null }));
vi.mock('./TicketDetailsSections', () => ({ default: () => null }));

import { useState } from 'react';
import TicketEndpointLine from './TicketEndpointLine';
import TicketSituationColumn from './TicketSituationColumn';
import TicketWorkbench from './TicketWorkbench';
import { useTicketEndpoint } from './useTicketEndpoint';
import type { TicketDetail } from './ticketConfig';

const DEVICE = {
  id: 'dev-1', hostname: 'ws-01', displayName: 'Front desk', status: 'online', osType: 'windows', osVersion: 'Windows 11 Pro',
  orgId: 'org-1', orgName: 'Acme', siteId: 's1', siteName: 'HQ', agentVersion: '9.9.9', lastSeenAt: '2026-01-01T00:00:00Z',
};
const link = (alertId: string, patch: object = {}) => ({
  id: `l-${alertId}`, alertId, linkType: 'manual', alertTitle: `Alert ${alertId}`, alertSeverity: 'high', alertStatus: 'active', ...patch,
});
let answers: Record<string, () => unknown | Promise<unknown>>;
const calls = (method: string) => fetchWithAuth.mock.calls
  .filter(([, init]) => (init?.method ?? 'GET') === method)
  .map(([url, init]) => [url, init?.body ? JSON.parse(init.body as string) : undefined]);
const reads = (path: string) => calls('GET').filter(([url]) => url === path).length;

beforeEach(() => {
  denied.clear();
  window.location.hash = '';
  answers = {
    'GET /devices/dev-1': () => DEVICE,
    'GET /devices/dev-1/sessions/active': () => ({ data: { activeUsers: [] } }),
    'GET /devices/dev-1/alerts?status=active&limit=3': () => ({ data: [{ id: 'a1', title: 'Alert a1', severity: 'high', status: 'active' }] }),
  };
  fetchWithAuth.mockReset().mockImplementation(async (url: string, init?: RequestInit) => {
    const found = answers[`${init?.method ?? 'GET'} ${url}`];
    if (!found) return Response.json({ error: `unexpected ${url}` }, { status: 404 });
    const body = await found();
    return body instanceof Response ? body : Response.json(body);
  });
  showToast.mockReset();
  navigateTo.mockReset();
});

const onAlertsChanged = vi.fn();
function Host({ links }: { links: TicketDetail['alertLinks'] }) {
  const endpoint = useTicketEndpoint('dev-1', true);
  const [alertLinks, setAlertLinks] = useState(links);
  const noop = () => {};
  return (
    <>
      <TicketEndpointLine deviceId="dev-1" deviceHostname="ws-01" endpoint={endpoint} canRemote onOpenDetails={noop} />
      <TicketSituationColumn
        ticket={{ id: 't1', deviceId: 'dev-1', deviceHostname: 'ws-01', orgId: 'org-1', assignedTo: null, alertLinks } as unknown as TicketDetail}
        merged={false} canEdit canWrite canWriteOrg mergedInto={null as never} categories={[]} callerRevision={0} onCallerChanged={noop} onFieldSave={noop}
        onTypeChange={noop} onCategoryChange={noop} onChecklistCounts={noop} canSavePartnerWideChecklist={false} endpoint={endpoint}
        onConfirmDevice={noop} onContactConfirmed={noop}
        onAlertLinksChange={(next) => { onAlertsChanged(next); if (next) setAlertLinks(next); }}
      />
    </>
  );
}
async function show(links: TicketDetail['alertLinks'] = []) {
  onAlertsChanged.mockReset();
  render(<Host links={links} />);
  await screen.findByTestId('ticket-endpoint-status');
  await waitFor(() => expect(screen.queryByTestId('ticket-endpoint-alerts') ?? screen.queryByTestId('ticket-endpoint-no-alerts')).not.toBeNull());
}
async function openMenu(testId = 'ticket-device-menu') {
  fireEvent.click(await screen.findByTestId(testId));
  return screen.findByRole('menu');
}
const actionIds = (menu: HTMLElement) => [...menu.querySelectorAll('[data-device-action]')].map((el) => el.getAttribute('data-device-action'));
const pick = (menu: HTMLElement, id: string) => fireEvent.click(menu.querySelector(`[data-device-action="${id}"]`)!);

describe('the device of a ticket', () => {
  it('has the record\'s menu, less what only the record page has', async () => {
    await show();
    const ids = actionIds(await openMenu());
    expect(ids).toEqual(expect.arrayContaining([
      'isolation', 'run-script', 'remote-tools', 'refresh-inventory', 'reboot', 'reboot-safe-mode', 'shutdown', 'force-reboot',
      'deploy-software', 'clear-sessions', 'restart-agent', 'move-site', 'maintenance-on', 'decommission',
    ]));
    expect(ids).not.toContain('edit-details');
    expect(ids).not.toContain('connect-desktop');
  });

  it('asks nothing more of the server before the menu is opened', async () => {
    await show();
    expect(calls('GET').map(([url]) => url).sort()).toEqual([
      '/devices/dev-1', '/devices/dev-1/alerts?status=active&limit=3', '/devices/dev-1/sessions/active',
    ]);
  });

  it('reboots through the record\'s question, then reads the device again', async () => {
    answers['POST /devices/dev-1/commands'] = () => ({ data: { id: 'c1' }, delivery: 'delivered' });
    await show();
    pick(await openMenu(), 'reboot');
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('ws-01');
    expect(calls('POST')).toEqual([]);
    answers['GET /devices/dev-1'] = () => ({ ...DEVICE, status: 'offline' });
    fireEvent.click(within(dialog).getByRole('button', { name: /reboot/i }));
    await waitFor(() => expect(calls('POST')).toEqual([['/devices/dev-1/commands', { type: 'reboot' }]]));
    await waitFor(() => expect(screen.getByTestId('ticket-endpoint-status')).toHaveTextContent('Offline'));
    // At the start, when the menu opened, and after the action.
    expect(reads('/devices/dev-1')).toBe(3);
  });

  it('offers no command without its permission', async () => {
    denied.add('devices:execute');
    await show();
    const ids = actionIds(await openMenu());
    expect(ids).not.toContain('reboot');
    expect(ids).not.toContain('isolation');
    expect(ids).not.toContain('refresh-inventory');
  });

  it('has no menu for somebody who may do nothing with it', async () => {
    for (const p of ['devices:execute', 'devices:write', 'devices:delete', 'devices:recover_agent', 'scripts:execute', 'remote:access', 'endpoint_messages:send', 'tickets:write', 'organizations:write', 'software:write', 'software:execute']) denied.add(p);
    await show();
    expect(screen.queryByTestId('ticket-device-menu')).toBeNull();
    expect(screen.queryByTestId('ticket-endpoint-line-menu')).toBeNull();
  });

  it('stays on the ticket after a removal', async () => {
    answers['DELETE /devices/dev-1'] = () => ({ success: true });
    await show();
    pick(await openMenu(), 'decommission');
    vi.useFakeTimers();
    try {
      fireEvent.click(screen.getByTestId('device-actions-remove-confirm'));
      await act(async () => { await vi.advanceTimersByTimeAsync(21_000); });
    } finally { vi.useRealTimers(); }
    expect(calls('DELETE')).toHaveLength(1);
    await waitFor(() => expect(reads('/devices/dev-1')).toBe(3));
    expect(navigateTo).not.toHaveBeenCalled();
  });

  it('keeps the newest answer about the device', async () => {
    await show();
    const late: Array<(v: unknown) => void> = [];
    answers['GET /devices/dev-1'] = () => new Promise((resolve) => { late.push(resolve); });
    fireEvent.keyDown(await openMenu(), { key: 'Escape' });
    await waitFor(() => expect(late).toHaveLength(1));
    await openMenu();
    await waitFor(() => expect(late).toHaveLength(2));
    await act(async () => { late[1]!({ ...DEVICE, status: 'maintenance' }); });
    expect(screen.getByTestId('ticket-endpoint-status')).toHaveTextContent('Maintenance');
    await act(async () => { late[0]!({ ...DEVICE, status: 'offline' }); });
    expect(screen.getByTestId('ticket-endpoint-status')).toHaveTextContent('Maintenance');
  });

  it('removes the device once, whichever of its menus is pressed', async () => {
    answers['DELETE /devices/dev-1'] = () => ({ success: true });
    await show();
    pick(await openMenu(), 'decommission');
    fireEvent.click(screen.getByTestId('device-actions-remove-confirm'));
    await waitFor(() => expect(screen.queryByTestId('device-actions-remove-confirm')).toBeNull());
    pick(await openMenu('ticket-endpoint-line-menu'), 'decommission');
    fireEvent.click(screen.getByTestId('device-actions-remove-confirm'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning' })));
    const undo = showToast.mock.calls.map(([toast]) => toast).filter((toast) => toast.type === 'undo');
    expect(undo).toHaveLength(1);
    act(() => undo[0].onUndo());
  });

  it('has the same menu beside the narrow line', async () => {
    await show();
    expect(actionIds(await openMenu('ticket-endpoint-line-menu'))).toContain('reboot');
  });
});

describe('the device as it is now', () => {
  const held = () => {
    let give!: (value: unknown) => void;
    answers['GET /devices/dev-1'] = () => new Promise((resolve) => { give = resolve; });
    return (value: unknown) => act(async () => { give(value); });
  };
  const item = (menu: HTMLElement, id: string) => menu.querySelector(`[data-device-action="${id}"]`);
  const MENUS = ['ticket-device-menu', 'ticket-endpoint-line-menu'];

  it.each(MENUS)('is read again when %s opens, and an action it does not allow is off', async (testId) => {
    await show();
    const give = held();
    const menu = await openMenu(testId);
    await waitFor(() => expect(reads('/devices/dev-1')).toBe(2));
    expect(screen.getByTestId('ticket-endpoint-status')).toHaveTextContent('Online');
    expect(item(menu, 'shutdown')).not.toHaveAttribute('aria-disabled');
    await give({ ...DEVICE, status: 'offline' });
    expect(item(menu, 'shutdown')).toHaveAttribute('aria-disabled', 'true');
    expect(item(menu, 'shutdown')).toHaveTextContent(/offline/i);
    expect(screen.getByTestId('ticket-endpoint-status')).toHaveTextContent('Offline');
  });

  it('turns the reboot question into the waiting one when the device is offline by now', async () => {
    await show();
    const give = held();
    pick(await openMenu(), 'reboot');
    const dialog = await screen.findByRole('dialog');
    await give({ ...DEVICE, status: 'offline' });
    expect(within(dialog).queryByRole('alert')).toBeNull();
    expect(dialog).toHaveTextContent('is not online. The reboot is queued and runs when the device checks in again.');
    expect(within(dialog).getByRole('button', { name: 'Reboot when online' })).not.toHaveAttribute('aria-disabled', 'true');
  });

  it('says in the question that shut down is not possible any more', async () => {
    const button = /shut ?down/i;
    await show();
    const give = held();
    pick(await openMenu(), 'shutdown');
    const dialog = await screen.findByRole('dialog');
    const confirm = () => within(dialog).getByRole('button', { name: button });
    expect(confirm()).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(confirm());
    await give({ ...DEVICE, status: 'offline' });
    expect(within(dialog).getByRole('alert')).toHaveTextContent(/offline/i);
    expect(confirm()).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(confirm());
    expect(calls('POST')).toEqual([]);
  });

  it('says that a reboot is already waiting and where to cancel it', async () => {
    answers['POST /devices/dev-1/commands'] = () => Response.json(
      { error: 'A reboot is already waiting for this device', code: 'ALREADY_PENDING', commandId: 'c1' }, { status: 409 },
    );
    answers['GET /devices/dev-1'] = () => ({ ...DEVICE, status: 'offline' });
    await show();
    pick(await openMenu(), 'reboot');
    const confirm = () => within(screen.getByRole('dialog')).getByRole('button', { name: 'Reboot when online' });
    await waitFor(() => expect(confirm()).not.toHaveAttribute('aria-disabled', 'true'));
    fireEvent.click(confirm());
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({
      type: 'warning', message: expect.stringMatching(/^A reboot is already waiting for .*Queued actions on the device's Overview tab\.$/),
    }));
  });

  it('asks the question as before when the state allows it', async () => {
    answers['POST /devices/dev-1/commands'] = () => ({ data: { id: 'c1' }, delivery: 'delivered' });
    await show();
    const give = held();
    pick(await openMenu(), 'shutdown');
    const dialog = await screen.findByRole('dialog');
    await give(DEVICE);
    expect(within(dialog).queryByRole('alert')).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: /shut ?down/i }));
    await waitFor(() => expect(calls('POST')).toEqual([['/devices/dev-1/commands', { type: 'shutdown' }]]));
  });

  it('takes Remove back when the device was removed meanwhile', async () => {
    await show();
    const give = held();
    pick(await openMenu(), 'decommission');
    await give({ ...DEVICE, status: 'decommissioned' });
    expect(screen.getByTestId('device-actions-remove-confirm')).toHaveAttribute('aria-disabled', 'true');
    expect(within(screen.getByRole('dialog')).getByRole('alert')).toBeInTheDocument();
  });

  it('takes Force reboot back when the device went offline meanwhile', async () => {
    await show();
    const give = held();
    pick(await openMenu(), 'force-reboot');
    fireEvent.change(await screen.findByTestId('force-reboot-hostname'), { target: { value: 'ws-01' } });
    expect(screen.getByTestId('force-reboot-confirm')).toBeDisabled();
    await give({ ...DEVICE, status: 'offline' });
    expect(screen.getByTestId('force-reboot-confirm')).toBeDisabled();
    expect(within(screen.getByRole('dialog')).getByRole('alert')).toHaveTextContent(/offline/i);
  });

  it('sends an action without a question only when the new state allows it', async () => {
    answers['POST /devices/dev-1/commands'] = () => ({ data: { id: 'c1' }, delivery: 'delivered' });
    await show();
    let give = held();
    pick(await openMenu(), 'refresh-inventory');
    expect(calls('POST')).toEqual([]);
    await give({ ...DEVICE, status: 'offline' });
    expect(calls('POST')).toEqual([]);
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning', message: expect.stringMatching(/offline/i) }));
    give = held();
    fireEvent.click(screen.getByTestId('ticket-device-menu'));
    await give(DEVICE);
    pick(await screen.findByRole('menu'), 'refresh-inventory');
    await waitFor(() => expect(calls('POST')).toEqual([['/devices/dev-1/commands', { type: 'refresh_inventory' }]]));
  });

  it('opens no dialog over what the person turned to meanwhile', async () => {
    await show();
    const give = held();
    pick(await openMenu(), 'run-script');
    fireEvent.mouseDown(screen.getByTestId('ticket-workbench-device-link'), { detail: 1 });
    await give(DEVICE);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning' }));
  });

  it('keeps the panel and says so when the read fails', async () => {
    await show();
    answers['GET /devices/dev-1'] = () => Response.json({ error: 'down' }, { status: 500 });
    const menu = await openMenu();
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning', message: expect.stringContaining('Front desk (ws-01)') })));
    expect(screen.getByTestId('ticket-endpoint-status')).toHaveTextContent('Online');
    expect(screen.queryByTestId('ticket-endpoint-failed')).toBeNull();
    pick(menu, 'shutdown');
    expect(within(await screen.findByRole('dialog')).getByRole('button', { name: /shut ?down/i })).not.toHaveAttribute('aria-disabled', 'true');
  });

  describe('and its isolation', () => {
    const start = (allowed: boolean, reason?: string) => ({ episodes: [], startEligibility: { allowed, reason } });
    /** The menu was open once, an hour ago: Isolate was possible then. */
    const reopened = async () => {
      answers['GET /devices/dev-1/network-isolation'] = () => start(true);
      await show();
      const menu = await openMenu();
      await waitFor(() => expect(item(menu, 'isolation')).not.toHaveAttribute('aria-disabled'));
      fireEvent.keyDown(menu, { key: 'Escape' });
      let give!: (value: unknown) => void;
      answers['GET /devices/dev-1/network-isolation'] = () => new Promise((resolve) => { give = resolve; });
      pick(await openMenu(), 'isolation');
      return (value: unknown) => act(async () => { give(value); });
    };

    it('asks nothing when it is not possible any more', async () => {
      const give = await reopened();
      expect(screen.queryByTestId('isolation-dialog')).toBeNull();
      await give(start(false, 'device_decommissioned'));
      expect(screen.queryByTestId('isolation-dialog')).toBeNull();
      expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning', message: expect.stringMatching(/^Isolate.*: ./) }));
    });

    it('opens its dialog once the state is read', async () => {
      const give = await reopened();
      expect(screen.queryByTestId('isolation-dialog')).toBeNull();
      await give(start(true));
      expect(await screen.findByTestId('isolation-dialog')).toBeInTheDocument();
    });

    it('does not put Release in the place of Isolate', async () => {
      const give = await reopened();
      await give({ episodes: [{ id: 'i1', observedState: 'isolated', desiredState: 'isolated', status: 'isolated', state: 'isolated' }], startEligibility: { allowed: false, reason: 'isolation_already_active' } });
      expect(screen.queryByTestId('isolation-dialog')).toBeNull();
      expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning' }));
    });
  });

  it('says so when it cannot be read any more, and the menu goes', async () => {
    await show();
    answers['GET /devices/dev-1'] = () => Response.json({ error: 'not found' }, { status: 404 });
    pick(await openMenu(), 'run-script');
    await waitFor(() => expect(screen.queryByTestId('ticket-device-menu')).toBeNull());
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning', message: expect.stringContaining('Front desk (ws-01)') }));
  });

  it('waits for the newest read when another one overtakes it', async () => {
    await show();
    const gives: Array<(value: unknown) => void> = [];
    answers['GET /devices/dev-1'] = () => new Promise((resolve) => { gives.push(resolve); });
    pick(await openMenu(), 'shutdown');
    const dialog = await screen.findByRole('dialog');
    // The other menu of the ticket reads the same device.
    fireEvent.click(screen.getByTestId('ticket-endpoint-line-menu'));
    await waitFor(() => expect(gives).toHaveLength(2));
    await act(async () => { gives[0]!(DEVICE); });
    const confirm = within(dialog).getByRole('button', { name: /shut ?down/i });
    expect(confirm).toHaveAttribute('aria-disabled', 'true');
    await act(async () => { gives[1]!(DEVICE); });
    expect(confirm).not.toHaveAttribute('aria-disabled', 'true');
  });

  it('gives a waiting action up when the menu is opened again', async () => {
    await show();
    answers['GET /devices/dev-1'] = () => new Promise(() => {});
    pick(await openMenu(), 'refresh-inventory');
    fireEvent.click(screen.getByTestId('ticket-device-menu'));
    expect(await screen.findByRole('menu')).toBeInTheDocument();
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning', message: expect.stringContaining('not started') }));
    expect(calls('POST')).toEqual([]);
  });

  it('is named with its hostname in the panel, the line, the menus and the questions', async () => {
    answers['GET /devices/dev-1'] = () => ({ ...DEVICE, osType: 'macos' });
    await show();
    expect(screen.getByTestId('ticket-workbench-device-link')).toHaveTextContent('Front desk (ws-01)');
    expect(screen.getByTestId('ticket-endpoint-line-open')).toHaveTextContent('Front desk (ws-01)');
    for (const testId of MENUS) expect(screen.getByTestId(testId)).toHaveAccessibleName(/Front desk \(ws-01\)/);
    for (const id of ['reboot', 'shutdown', 'force-reboot', 'clear-sessions', 'restart-agent', 'install-homebrew', 'decommission', 'maintenance-on', 'run-script']) {
      pick(await openMenu(), id);
      expect(await screen.findByRole('dialog'), id).toHaveTextContent('Front desk (ws-01)');
      fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    }
  });

  it('runs scripts of its own organization', async () => {
    await show();
    pick(await openMenu(), 'run-script');
    await waitFor(() => expect(calls('GET').some(([url]) => String(url).startsWith('/scripts'))).toBe(true));
    const url = String(calls('GET').find(([u]) => String(u).startsWith('/scripts'))![0]);
    expect(new URL(url, 'http://x').searchParams.get('orgId')).toBe('org-1');
  });

  it('is read again after a force reboot and after an isolation', async () => {
    answers['POST /devices/dev-1/force-reboot'] = () => ({ success: true, data: { id: 'c1' } });
    answers['GET /devices/dev-1/network-isolation'] = () => ({ episodes: [], startEligibility: { allowed: true } });
    answers['POST /devices/dev-1/network-isolation'] = () => ({ data: { id: 'i1' } });
    await show();
    pick(await openMenu(), 'force-reboot');
    await waitFor(() => expect(reads('/devices/dev-1')).toBe(2));
    fireEvent.change(await screen.findByTestId('force-reboot-hostname'), { target: { value: 'ws-01' } });
    await waitFor(() => expect(screen.getByTestId('force-reboot-confirm')).toBeEnabled());
    fireEvent.click(screen.getByTestId('force-reboot-confirm'));
    await waitFor(() => expect(calls('POST')).toHaveLength(1));
    await waitFor(() => expect(reads('/devices/dev-1')).toBe(3));

    const menu = await openMenu();
    await waitFor(() => expect(item(menu, 'isolation')).not.toHaveAttribute('aria-disabled'));
    await waitFor(() => expect(reads('/devices/dev-1')).toBe(4));
    pick(menu, 'isolation');
    const form = await screen.findByTestId('isolation-dialog');
    expect(form).toHaveTextContent('Front desk (ws-01)');
    fireEvent.change(within(form).getByTestId('isolation-reason'), { target: { value: 'Malware' } });
    fireEvent.change(within(form).getByTestId('isolation-incident-title'), { target: { value: 'Malware' } });
    fireEvent.submit(form);
    await waitFor(() => expect(calls('POST')).toHaveLength(2));
    await waitFor(() => expect(reads('/devices/dev-1')).toBe(5));
  });
});

describe('who is signed in', () => {
  it('is not "No one" on the narrow line when it could not be read', async () => {
    answers['GET /devices/dev-1/sessions/active'] = () => Response.json({ error: 'x' }, { status: 500 });
    await show();
    const line = screen.getByTestId('ticket-endpoint-line-state');
    await waitFor(() => expect(line).toHaveTextContent('Signed in: Unknown'));
    expect(line).not.toHaveTextContent('No one signed in');
  });
});

describe('the alerts of a ticket', () => {
  it('draws one kind of row in both lists, with the status', async () => {
    await show([link('a2', { alertStatus: 'resolved', alertSeverity: 'critical' })] as never);
    const linked = screen.getByTestId('ticket-alert-a2');
    expect(linked).toHaveTextContent('Critical');
    expect(linked).toHaveTextContent('Resolved');
    // As on the alerts page, a resolved alert can still be dismissed, from the menu.
    expect(within(linked).getAllByRole('button')).toEqual([screen.getByTestId('ticket-alert-menu-a2')]);
    const own = screen.getByTestId('ticket-endpoint-alert-a1');
    expect(own).toHaveTextContent('Active');
    expect(within(own).getAllByRole('button')).toHaveLength(3);
    expect(within(own).getByRole('link')).toHaveAttribute('href', '/alerts#a1');
  });

  it('acknowledges in both lists at once and reads the device\'s alerts again', async () => {
    answers['POST /alerts/a1/acknowledge'] = () => ({ id: 'a1', status: 'acknowledged' });
    await show([link('a1')] as never);
    answers['GET /devices/dev-1/alerts?status=active&limit=3'] = () => ({ data: [] });
    fireEvent.click(screen.getByTestId('ticket-alert-ack-a1'));
    expect(await screen.findByTestId('ticket-endpoint-no-alerts')).toBeInTheDocument();
    expect(calls('POST')).toEqual([['/alerts/a1/acknowledge', undefined]]);
    const row = screen.getByTestId('ticket-alert-a1');
    expect(row).toHaveTextContent('Acknowledged');
    expect(screen.queryByTestId('ticket-alert-ack-a1')).toBeNull();
    expect(screen.getByTestId('ticket-alert-resolve-a1')).toBeInTheDocument();
    expect(reads('/devices/dev-1/alerts?status=active&limit=3')).toBe(2);
  });

  it('shows the only alert as acknowledged until the list is read again', async () => {
    answers['POST /alerts/a1/acknowledge'] = () => ({ id: 'a1', status: 'acknowledged' });
    await show();
    answers['GET /devices/dev-1/alerts?status=active&limit=3'] = () => new Promise(() => {});
    fireEvent.click(screen.getByTestId('ticket-endpoint-alert-ack-a1'));
    await waitFor(() => expect(screen.getByTestId('ticket-endpoint-alert-a1')).toHaveTextContent('Acknowledged'));
    expect(screen.queryByTestId('ticket-endpoint-alert-ack-a1')).toBeNull();
    expect(screen.queryByTestId('ticket-endpoint-line-alerts')).toBeNull();
  });

  it('never paints the alerts of one ticket on the next', async () => {
    const ticket = (id: string, alert: string) => ({ data: {
      id, internalNumber: id, subject: id, status: 'open', priority: 'normal', source: 'portal', orgId: 'org-1', orgName: 'Acme', deviceId: null, deviceHostname: null,
      assignedTo: null, tags: [], createdAt: '2026-06-01T10:00:00Z', updatedAt: '2026-06-01T10:00:00Z', comments: [], alertLinks: [link(alert)],
    } });
    answers['GET /tickets/t-a'] = () => ticket('t-a', 'a1');
    answers['GET /tickets/t-b'] = () => ticket('t-b', 'b1');
    let accept!: (v: unknown) => void;
    answers['POST /alerts/a1/acknowledge'] = () => new Promise((resolve) => { accept = resolve; });
    const { rerender } = render(<TicketWorkbench ticketId="t-a" />);
    fireEvent.click(await screen.findByTestId('ticket-alert-ack-a1'));
    await waitFor(() => expect(accept).toBeDefined());
    rerender(<TicketWorkbench ticketId="t-b" />);
    await screen.findByTestId('ticket-alert-b1');
    await act(async () => { accept({ id: 'a1', status: 'acknowledged' }); });
    expect(screen.getByTestId('ticket-alert-b1')).toHaveTextContent('Active');
    expect(screen.queryByTestId('ticket-alert-a1')).toBeNull();
  });

  it('paints an acknowledged alert on its ticket and reads the ticket again', async () => {
    let status = 'active';
    answers['GET /tickets/t-a'] = () => ({ data: {
      id: 't-a', internalNumber: 't-a', subject: 't-a', status: 'open', priority: 'normal', source: 'portal', orgId: 'org-1', orgName: 'Acme', deviceId: null, deviceHostname: null,
      assignedTo: null, tags: [], createdAt: '2026-06-01T10:00:00Z', updatedAt: '2026-06-01T10:00:00Z', comments: [], alertLinks: [link('a1', { alertStatus: status })],
    } });
    answers['POST /alerts/a1/acknowledge'] = () => { status = 'acknowledged'; return { id: 'a1', status }; };
    render(<TicketWorkbench ticketId="t-a" />);
    fireEvent.click(await screen.findByTestId('ticket-alert-ack-a1'));
    await waitFor(() => expect(screen.getByTestId('ticket-alert-a1')).toHaveTextContent('Acknowledged'));
    await waitFor(() => expect(reads('/tickets/t-a')).toBe(2));
  });

  // The ticket before stays drawn until the next one is read.
  it('hands the next ticket nothing when an acknowledge answers while it is read', async () => {
    const ticket = (id: string, alert: string) => ({ data: {
      id, internalNumber: id, subject: id, status: 'open', priority: 'normal', source: 'portal', orgId: 'org-1', orgName: 'Acme', deviceId: null, deviceHostname: null,
      assignedTo: null, tags: [], createdAt: '2026-06-01T10:00:00Z', updatedAt: '2026-06-01T10:00:00Z', comments: [], alertLinks: [link(alert)],
    } });
    let accept!: (v: unknown) => void;
    let giveB!: (v: unknown) => void;
    answers['GET /tickets/t-a'] = () => ticket('t-a', 'a1');
    answers['GET /tickets/t-b'] = () => new Promise((resolve) => { giveB = resolve; });
    answers['POST /alerts/a1/acknowledge'] = () => new Promise((resolve) => { accept = resolve; });
    const onTicketPatched = vi.fn();
    const { rerender } = render(<TicketWorkbench ticketId="t-a" onTicketPatched={onTicketPatched} />);
    fireEvent.click(await screen.findByTestId('ticket-alert-ack-a1'));
    await waitFor(() => expect(accept).toBeDefined());
    rerender(<TicketWorkbench ticketId="t-b" onTicketPatched={onTicketPatched} />);
    await waitFor(() => expect(giveB).toBeDefined());
    await act(async () => { accept({ id: 'a1', status: 'acknowledged' }); });
    expect(onTicketPatched).not.toHaveBeenCalled();
    expect(reads('/tickets/t-b')).toBe(1);
    await act(async () => { giveB(ticket('t-b', 'b1')); });
    expect(await screen.findByTestId('ticket-alert-b1')).toHaveTextContent('Active');
    expect(screen.queryByTestId('ticket-alert-a1')).toBeNull();
  });

  it('changes only the linked alert that was acknowledged', async () => {
    answers['POST /alerts/a1/acknowledge'] = () => ({ id: 'a1', status: 'acknowledged' });
    await show([link('a1'), link('a2'), link('a3', { alertStatus: 'resolved' })] as never);
    fireEvent.click(screen.getByTestId('ticket-alert-ack-a1'));
    await waitFor(() => expect(screen.getByTestId('ticket-alert-a1')).toHaveTextContent('Acknowledged'));
    expect(screen.getByTestId('ticket-alert-status-a2')).toHaveTextContent('Active');
    expect(screen.getByTestId('ticket-alert-status-a3')).toHaveTextContent('Resolved');
  });

  it('offers nothing for a dismissed alert', async () => {
    await show([link('a2', { alertStatus: 'dismissed' })] as never);
    expect(within(screen.getByTestId('ticket-alert-a2')).queryByRole('button')).toBeNull();
  });

  const itemsOf = async (testId: string) => {
    fireEvent.click(screen.getByTestId(testId));
    return within(await screen.findByRole('menu')).getAllByRole('menuitem').map((el) => el.getAttribute('data-testid'));
  };

  it.each([
    ['active', ['suppress', 'dismiss']],
    ['acknowledged', ['suppress', 'dismiss']],
    ['suppressed', ['unsuppress', 'dismiss']],
    ['resolved', ['dismiss']],
  ])('the menu of a %s alert offers %s, as the alerts page does', async (alertStatus, actions) => {
    await show([link('a2', { alertStatus })] as never);
    expect(await itemsOf('ticket-alert-menu-a2')).toEqual(actions.map((a) => `ticket-alert-${a}-a2`));
  });

  it('suppresses from the ticket: asks for how long, then shows the new state in the row', async () => {
    answers['POST /alerts/a1/suppress'] = () => ({ id: 'a1', status: 'suppressed' });
    await show([link('a1')] as never);
    answers['GET /devices/dev-1/alerts?status=active&limit=3'] = () => ({ data: [] });
    fireEvent.click(screen.getByTestId('ticket-alert-menu-a1'));
    fireEvent.click(await screen.findByTestId('ticket-alert-suppress-a1'));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Alert a1');
    expect(calls('POST')).toEqual([]);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Suppress' }));
    await waitFor(() => expect(screen.getByTestId('ticket-alert-status-a1')).toHaveTextContent('Suppressed'));
    expect(calls('POST').map(([url]) => url)).toEqual(['/alerts/a1/suppress']);
    expect(await screen.findByTestId('ticket-endpoint-no-alerts')).toBeInTheDocument();
  });

  it('ends a suppression from the ticket and shows the status the server gave back', async () => {
    answers['POST /alerts/a2/unsuppress'] = () => ({ id: 'a2', status: 'acknowledged' });
    await show([link('a2', { alertStatus: 'suppressed' })] as never);
    fireEvent.click(screen.getByTestId('ticket-alert-menu-a2'));
    fireEvent.click(await screen.findByTestId('ticket-alert-unsuppress-a2'));
    await waitFor(() => expect(screen.getByTestId('ticket-alert-status-a2')).toHaveTextContent('Acknowledged'));
  });

  it('dismisses the alert of the device only after the question', async () => {
    answers['POST /alerts/a1/dismiss'] = () => ({ id: 'a1', status: 'dismissed' });
    await show();
    answers['GET /devices/dev-1/alerts?status=active&limit=3'] = () => ({ data: [] });
    fireEvent.click(screen.getByTestId('ticket-endpoint-alert-menu-a1'));
    fireEvent.click(await screen.findByTestId('ticket-endpoint-alert-dismiss-a1'));
    const confirm = await screen.findByTestId('alert-dismiss-confirm');
    expect(calls('POST')).toEqual([]);
    fireEvent.click(confirm);
    expect(await screen.findByTestId('ticket-endpoint-no-alerts')).toBeInTheDocument();
    expect(calls('POST').map(([url]) => url)).toEqual(['/alerts/a1/dismiss']);
  });

  it('resolves through the dialog of the alerts list', async () => {
    answers['POST /alerts/a1/resolve'] = () => ({ id: 'a1', status: 'resolved' });
    await show();
    fireEvent.click(screen.getByTestId('ticket-endpoint-alert-resolve-a1'));
    fireEvent.change(await screen.findByTestId('alert-resolve-note'), { target: { value: 'Freed space' } });
    expect(calls('POST')).toEqual([]);
    answers['GET /devices/dev-1/alerts?status=active&limit=3'] = () => ({ data: [] });
    fireEvent.click(screen.getByTestId('alert-resolve-confirm'));
    expect(await screen.findByTestId('ticket-endpoint-no-alerts')).toBeInTheDocument();
    expect(calls('POST')).toEqual([['/alerts/a1/resolve', { note: 'Freed space' }]]);
  });

  it.each([['alerts:acknowledge', ['resolve', 'menu']], ['alerts:write', ['ack']]])('without %s only %s is there', async (perm, left) => {
    denied.add(perm);
    await show([link('a1')] as never);
    const row = within(screen.getByTestId('ticket-alert-a1'));
    expect(row.getAllByRole('button')).toHaveLength(left.length);
    for (const part of left) expect(row.getByTestId(`ticket-alert-${part}-a1`)).toBeInTheDocument();
  });

  it('never lets an older answer bring an alert back', async () => {
    answers['POST /alerts/a1/acknowledge'] = () => ({ id: 'a1', status: 'acknowledged' });
    answers['POST /alerts/a3/acknowledge'] = () => ({ id: 'a3', status: 'acknowledged' });
    const both = { data: [{ id: 'a1', title: 'One', severity: 'high' }, { id: 'a3', title: 'Three', severity: 'low' }] };
    const path = 'GET /devices/dev-1/alerts?status=active&limit=3';
    answers[path] = () => both;
    await show();
    const late: Array<(v: unknown) => void> = [];
    answers[path] = () => new Promise((resolve) => { late.push(resolve); });
    fireEvent.click(screen.getByTestId('ticket-endpoint-alert-ack-a1'));
    await waitFor(() => expect(late).toHaveLength(1));
    fireEvent.click(screen.getByTestId('ticket-endpoint-alert-ack-a3'));
    await waitFor(() => expect(late).toHaveLength(2));
    await act(async () => { late[1]!({ data: [] }); });
    await act(async () => { late[0]!({ data: [both.data[1]] }); });
    expect(screen.getByTestId('ticket-endpoint-no-alerts')).toBeInTheDocument();
    expect(screen.queryByTestId('ticket-endpoint-line-alerts')).toBeNull();
  });

  it('reads the ticket again when the alert was changed by somebody else', async () => {
    answers['POST /alerts/a2/acknowledge'] = () => Response.json({ error: 'changed' }, { status: 409 });
    await show([link('a2')] as never);
    fireEvent.click(screen.getByTestId('ticket-alert-ack-a2'));
    await waitFor(() => expect(onAlertsChanged).toHaveBeenCalledWith(undefined));
    expect(screen.getByTestId('ticket-alert-a2')).toHaveTextContent('Active');
  });
});
