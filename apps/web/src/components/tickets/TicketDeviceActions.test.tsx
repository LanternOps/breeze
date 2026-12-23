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
    const body = found ? await found() : undefined;
    if (body instanceof Response) return body;
    return found ? Response.json(body) : Response.json({ error: `unexpected ${url}` }, { status: 404 });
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
        merged={false} canEdit mergedInto={null as never} categories={[]} callerRevision={0} onCallerChanged={noop} onFieldSave={noop}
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
    expect(reads('/devices/dev-1')).toBe(2);
  });

  it('offers no command without its permission', async () => {
    denied.add('devices:execute');
    await show();
    const ids = actionIds(await openMenu());
    expect(ids).not.toContain('reboot');
    expect(ids).not.toContain('isolation');
    expect(ids).not.toContain('refresh-inventory');
  });

  it('stays on the ticket after a removal', async () => {
    answers['DELETE /devices/dev-1'] = () => ({ success: true });
    await show();
    pick(await openMenu(), 'decommission');
    vi.useFakeTimers();
    try {
      fireEvent.click(screen.getByTestId('device-actions-remove-confirm'));
      await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
    } finally { vi.useRealTimers(); }
    expect(calls('DELETE')).toHaveLength(1);
    await waitFor(() => expect(reads('/devices/dev-1')).toBe(2));
    expect(navigateTo).not.toHaveBeenCalled();
  });

  it('keeps the newest answer about the device', async () => {
    answers['POST /devices/dev-1/commands'] = () => ({ data: { id: 'c1' }, delivery: 'delivered' });
    await show();
    const late: Array<(v: unknown) => void> = [];
    answers['GET /devices/dev-1'] = () => new Promise((resolve) => { late.push(resolve); });
    for (const n of [1, 2]) {
      pick(await openMenu(), 'refresh-inventory');
      await waitFor(() => expect(late).toHaveLength(n));
    }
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

describe('the alerts of a ticket', () => {
  it('draws one kind of row in both lists, with the status', async () => {
    await show([link('a2', { alertStatus: 'resolved', alertSeverity: 'critical' })] as never);
    const linked = screen.getByTestId('ticket-alert-a2');
    expect(linked).toHaveTextContent('Critical');
    expect(linked).toHaveTextContent('Resolved');
    expect(within(linked).queryByRole('button')).toBeNull();
    const own = screen.getByTestId('ticket-endpoint-alert-a1');
    expect(own).toHaveTextContent('Active');
    expect(within(own).getAllByRole('button')).toHaveLength(2);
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

  it.each([['alerts:acknowledge', 'resolve'], ['alerts:write', 'ack']])('without %s only the other action is there', async (perm, left) => {
    denied.add(perm);
    await show([link('a1')] as never);
    const row = within(screen.getByTestId('ticket-alert-a1'));
    expect(row.getAllByRole('button')).toHaveLength(1);
    expect(row.getByTestId(`ticket-alert-${left}-a1`)).toBeInTheDocument();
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
