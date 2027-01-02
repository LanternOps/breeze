/**
 * The Tickets tab on the real device record: its filters leave the address with
 * the tab and come back with Back, and its number follows what is done on it.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import DeviceDetails from './DeviceDetails';
import type { Device } from './deviceTypes';
import { useAuthStore } from '../../stores/auth';

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: fetchMock,
}));
vi.mock('../extensions/ExtensionSlotHost', () => ({ useExtensionSlotDescriptors: () => [], default: () => null }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('./DeviceAlertHistory', () => ({ default: () => <div data-testid="alerts-tab" /> }));

const device = {
  id: 'device-1', hostname: 'edge-01', displayName: 'Edge 01', os: 'windows', osVersion: '11', status: 'online',
  cpuPercent: 1, ramPercent: 1, uptimeSeconds: 60, lastSeen: '2026-02-09T10:00:00.000Z', orgId: 'org-1', orgName: 'Org One',
  siteId: 'site-1', siteName: 'HQ', agentVersion: '1.0.0', pendingReboot: false,
} as Device;
const ticket = (n: number, status = 'open') => ({
  id: `t${n}`, internalNumber: `T-${n}`, subject: `Subject ${n}`, status, priority: 'normal', orgId: 'org-1',
  assignedTo: null, assigneeName: null, slaBreachedAt: null, firstResponseAt: null,
  createdAt: '2026-02-01T09:00:00.000Z', updatedAt: '2026-02-09T09:00:00.000Z',
});

// jsdom reports 0 for every width; with room, the tabs stand in the row.
const width = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth');
let rows: ReturnType<typeof ticket>[];
beforeEach(() => {
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 4000 });
  vi.clearAllMocks();
  rows = [ticket(1), ticket(2), ticket(3, 'resolved')];
  useAuthStore.setState({ user: { id: 'me', name: 'Test Tech', permissions: [{ resource: '*', action: '*' }] } as never });
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method === 'DELETE') { rows = rows.filter((row) => !url.endsWith(row.id)); return Response.json({ data: {} }); }
    if (init?.method === 'POST' && url.endsWith('/assign')) return Response.json({ data: { status: 'open' } });
    if (url.endsWith('/tab-counts')) return Response.json({ data: { alerts: 0, anomalies: 0, operatorTasks: 0, tickets: rows.filter((row) => row.status !== 'resolved').length } });
    if (url.startsWith('/tickets?')) {
      const q = new URLSearchParams(url.split('?')[1]);
      const hits = rows.filter((row) => (!q.get('status') || row.status === q.get('status')) && row.subject.includes(q.get('search') ?? ''));
      return Response.json({ data: hits, pagination: { total: hits.length } });
    }
    return Response.json({}, { status: 404 });
  });
});
afterEach(() => {
  if (width) Object.defineProperty(HTMLElement.prototype, 'clientWidth', width);
  else delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
  window.history.replaceState(null, '', '/');
});

const openRecord = async (hash: string) => {
  window.history.replaceState(null, '', `/devices/device-1${hash}`);
  render(<DeviceDetails device={device} />);
  await screen.findByTestId('device-tickets-search');
  await waitFor(() => expect(tab('tickets')).toHaveTextContent('2'));
};
const tab = (name: string) => screen.getByTestId(`device-tab-${name}`);
const countReads = () => fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/tab-counts')).length;

describe('the filters of the Tickets tab', () => {
  it('leave the address with the tab, and Back shows the same tickets', async () => {
    await openRecord('#tickets&ticketStatus=resolved&ticketRows=100');
    await screen.findByText('Subject 3');
    fireEvent.click(tab('alerts'));
    await screen.findByTestId('alerts-tab');
    expect(window.location.hash).toBe('#alerts');
    act(() => window.history.back());
    await screen.findByText('Subject 3');
    expect(window.location.hash).toBe('#tickets&ticketStatus=resolved&ticketRows=100');
    expect(screen.queryByText('Subject 1')).toBeNull();
    expect(screen.getByTestId('device-tickets-status')).toHaveValue('resolved');
  });

  it('do so too right from the search field, before the typing has paused', async () => {
    const user = userEvent.setup();
    await openRecord('#tickets');
    await user.type(screen.getByTestId('device-tickets-search'), 'Subject 2');
    await user.click(tab('alerts'));
    await screen.findByTestId('alerts-tab');
    expect(window.location.hash).toBe('#alerts');
    // Nothing that was still waiting brings the tab or its search back.
    await act(async () => { await new Promise((done) => setTimeout(done, 400)); });
    expect(window.location.hash).toBe('#alerts');
    expect(screen.getByTestId('alerts-tab')).toBeInTheDocument();
    act(() => window.history.back());
    await waitFor(() => expect(screen.getByTestId('device-tickets-search')).toHaveValue('Subject 2'));
    await screen.findByText('Subject 2');
    await waitFor(() => expect(screen.queryByText('Subject 1')).toBeNull());
  });

  it('are cleared by a click on the open tab', async () => {
    await openRecord('#tickets&ticketStatus=resolved');
    await screen.findByText('Subject 3');
    fireEvent.click(tab('tickets'));
    await screen.findByText('Subject 1');
    expect(window.location.hash).toBe('#tickets');
  });
});

describe('the number on the Tickets tab', () => {
  it('is read again after a deletion', async () => {
    await openRecord('#tickets');
    fireEvent.click(await screen.findByTestId('device-ticket-menu-t1'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete ticket' }));
    fireEvent.click(await screen.findByTestId('device-ticket-delete-confirm'));
    await waitFor(() => expect(tab('tickets')).toHaveTextContent('1'));
  });

  it('is read again after an assignment', async () => {
    await openRecord('#tickets');
    fireEvent.click(await screen.findByTestId('device-ticket-menu-t1'));
    const before = countReads();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Assign to me' }));
    await waitFor(() => expect(countReads()).toBe(before + 1));
  });
});
