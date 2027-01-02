import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import NetworkChangesPanel from './NetworkChangesPanel';
import { fetchWithAuth } from '../../stores/auth';
import { showToast } from '../shared/Toast';
import { rowAction, tableRows } from './rowActionsTestKit';

vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }) }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('../shared/Toast', async (importOriginal) => ({ ...(await importOriginal<typeof import('../shared/Toast')>()), showToast: vi.fn() }));

const DEVICE = 'dddddddd-0000-4000-8000-000000000001';
const fetchMock = vi.mocked(fetchWithAuth);
const res = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const change = (n: number, over: object = {}) => ({
  id: `evt-${n}`, orgId: 'org-1', siteId: 's-1', eventType: 'new_device', ipAddress: `192.0.2.${n}`, hostname: `host-${n}`,
  acknowledged: false, detectedAt: '2026-12-01T00:00:00.000Z', createdAt: '2026-12-01T00:00:00.000Z', ...over,
});

let rows: Array<ReturnType<typeof change>>;
let refuse: number | null;
/** What a read of the changes ends with instead of its rows. */
let readEnds: (() => Response | Promise<Response>) | null;
beforeEach(async () => {
  vi.clearAllMocks();
  window.history.replaceState(null, '', '/discovery#changes');
  rows = [change(1), change(2)];
  refuse = null;
  readEnds = null;
  fetchMock.mockImplementation(async (input, init) => {
    const url = String(input);
    if (init?.method === 'POST') {
      if (refuse !== null) return res({ error: 'Not for you' }, refuse);
      const id = url.split('/')[3];
      if (url.endsWith('/acknowledge')) rows = rows.filter((row) => row.id !== id);
      if (url.endsWith('/link-device')) rows = rows.map((row) => (row.id === id ? { ...row, linkedDeviceId: DEVICE } : row));
      return res({ success: true });
    }
    if (url.startsWith('/network/changes') && readEnds) return readEnds();
    if (url.startsWith('/network/changes')) return res({ data: rows, pagination: { total: rows.length } });
    if (url.startsWith('/devices/options')) {
      return res({
        data: [{ id: DEVICE, hostname: 'reception-pc', displayName: null, osType: 'linux', status: 'online', siteId: null, siteName: null }],
        page: { nextCursor: null, returned: 1, total: 1, hasMore: false, observedAt: '2026-12-01T00:00:00.000Z' },
      });
    }
    return res({ data: [{ id: 'p-1', name: 'HQ sweep', alertSettings: { enabled: true, alertOnNew: true } }] });
  });
  render(<NetworkChangesPanel currentOrgId="org-1" siteOptions={[]} timezone="UTC" />);
  await waitFor(() => expect(screen.getByTestId('responsive-table-desktop')).toHaveTextContent('host-2'));
});

const posts = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST').map(([url]) => String(url));
const names = () => tableRows().map((row) => /host-\d/.exec(row.textContent!)?.[0]);

describe('a read that does not end with rows', () => {
  const withType = async () => {
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'New asset' })); });
  };

  it('that took too long is asked again by Retry', async () => {
    readEnds = () => res({ error: 'timeout' }, 504);
    await withType();
    const retry = await screen.findByRole('button', { name: /retry|try again/i });
    readEnds = null;
    fireEvent.click(retry);
    await waitFor(() => expect(names()).toEqual(['host-1', 'host-2']));
  });

  it('because the session has ended never says that there are no changes', async () => {
    readEnds = () => { throw Object.assign(new Error('Session expired'), { name: 'AuthSessionExpiredError' }); };
    await withType();
    expect(await screen.findByTestId('network-changes-state-loading')).toBeInTheDocument();
    expect(screen.queryByText(/No unacknowledged change events/)).toBeNull();
  });
});

describe('the question about the ticked changes', () => {
  const ask = async () => {
    for (const row of tableRows()) fireEvent.click(within(row).getByRole('checkbox'));
    fireEvent.click(screen.getByTestId('network-changes-bulk-action-acknowledge'));
    return within(await screen.findByRole('dialog'));
  };

  it('closes when the list behind it is asked with another filter', async () => {
    await ask();
    await act(async () => {
      window.history.replaceState(null, '', '/discovery#changes&changes.type=rogue_device');
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(posts()).toEqual([]);
  });

  it('one that was refused is counted, and only what the list read again shows as acknowledged loses its tick', async () => {
    const usual = fetchMock.getMockImplementation()!;
    let read = () => undefined as void;
    fetchMock.mockImplementation(async (input, init) => {
      if (String(input).endsWith('/bulk-acknowledge')) {
        rows = [change(2)];
        // The answer has no ids; until the list is read again nothing is taken for done.
        return res({ success: true, acknowledgedCount: 1, requestedCount: 2, inaccessibleCount: 1 });
      }
      if (rows.length === 1 && String(input).startsWith('/network/changes?')) await new Promise<void>((done) => { read = done; });
      return usual(input, init);
    });
    const dialog = await ask();
    await act(async () => { fireEvent.click(dialog.getByRole('button', { name: 'Acknowledge' })); });
    expect(showToast).toHaveBeenCalledExactlyOnceWith({
      type: 'warning', message: 'Acknowledged 1 event.',
      detail: '1 was not acknowledged: it no longer exists or you have no access to it. The answer does not say which one.',
    });
    expect(screen.getByTestId('network-changes-bulk')).toHaveTextContent('2 selected');
    await act(async () => read());
    await waitFor(() => expect(names()).toEqual(['host-2']));
    expect(screen.getByTestId('network-changes-bulk')).toHaveTextContent('1 selected');
  });

  it('does not send one that was acknowledged by itself in the meantime', async () => {
    let answer = (_: Response) => undefined as void;
    const usual = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((input, init) => (String(input).endsWith('/evt-1/acknowledge')
      ? new Promise<Response>((done) => { answer = done; })
      : usual(input, init)));
    fireEvent.click(rowAction('Acknowledge', 'host-1'));
    await waitFor(() => expect(posts()).toHaveLength(1));
    const dialog = await ask();
    await act(async () => { answer(res({ success: true })); });
    await act(async () => { fireEvent.click(dialog.getByRole('button', { name: 'Acknowledge' })); });
    const bulk = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/bulk-acknowledge'));
    expect(JSON.parse(String(bulk?.[1]?.body))).toEqual({ eventIds: ['evt-2'] });
  });
});

describe('a change that is acknowledged by itself', () => {
  it('leaves the list of the unacknowledged ones, and that is said', async () => {
    fireEvent.click(rowAction('Acknowledge', 'host-1'));
    await waitFor(() => expect(names()).toEqual(['host-2']));
    expect(posts()).toEqual(['/network/changes/evt-1/acknowledge']);
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith({ type: 'success', message: 'Event acknowledged.' });
  });

  it('a refusal is said once, and switches acknowledging off with the reason', async () => {
    refuse = 403;
    fireEvent.click(rowAction('Acknowledge', 'host-1'));
    const reason = /^The server refused the last acknowledgement/;
    expect(await screen.findByRole('alert')).toHaveTextContent(reason);
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(names()).toEqual(['host-1', 'host-2']);
    const off = rowAction('Acknowledge', 'host-1');
    expect(off).toHaveAttribute('aria-disabled', 'true');
    expect(off).toHaveTextContent('so acknowledging is switched off here');
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    fireEvent.click(within(tableRows()[0]!).getByRole('checkbox'));
    expect(screen.getByTestId('network-changes-bulk-action-acknowledge')).toHaveAttribute('aria-disabled', 'true');
  });
});

describe('the details of a change', () => {
  const open = async (name = 'Details') => {
    fireEvent.click(rowAction(name, 'host-1'));
    return within(await screen.findByRole('dialog'));
  };

  it('a failure is said in them, not in a message beside them too', async () => {
    refuse = 500;
    const dialog = await open();
    fireEvent.click(dialog.getByRole('button', { name: 'Acknowledge' }));
    expect(await dialog.findByText('Not for you')).toBeInTheDocument();
    expect(showToast).not.toHaveBeenCalled();
  });

  it('keep a note that is being written while a device is linked', async () => {
    const dialog = await open('Link');
    fireEvent.change(dialog.getByPlaceholderText('Optional acknowledgement notes'), { target: { value: 'asked reception' } });
    fireEvent.click(await dialog.findByRole('radio'));
    await act(async () => { fireEvent.click(dialog.getByRole('button', { name: 'Link Device' })); });
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'success', message: 'Device linked.' }));
    await waitFor(() => expect(within(screen.getByTestId('responsive-table-desktop')).getByText('reception-pc')).toBeInTheDocument());
    expect(dialog.getByPlaceholderText('Optional acknowledgement notes')).toHaveValue('asked reception');
  });

  it('shows the linked device while the list is still being read again', async () => {
    const dialog = await open('Link');
    fireEvent.click(await dialog.findByRole('radio'));
    readEnds = () => new Promise<never>(() => {});
    await act(async () => { fireEvent.click(dialog.getByRole('button', { name: 'Link Device' })); });
    const named = await within(screen.getByRole('dialog')).findByRole('link', { name: /reception-pc/ });
    expect(named).toHaveAttribute('href', `/devices/${DEVICE}`);
  });

  it('keep the note when the list that is read again no longer holds the change', async () => {
    const dialog = await open('Link');
    fireEvent.change(dialog.getByPlaceholderText('Optional acknowledgement notes'), { target: { value: 'asked reception' } });
    fireEvent.click(await dialog.findByRole('radio'));
    readEnds = () => res({ data: [change(2)], pagination: { total: 1 } });
    await act(async () => { fireEvent.click(dialog.getByRole('button', { name: 'Link Device' })); });
    await waitFor(() => expect(names()).toEqual(['host-2']));
    expect(within(screen.getByRole('dialog')).getByPlaceholderText('Optional acknowledgement notes')).toHaveValue('asked reception');
  });

  it('close with the acknowledged change, and do not open again when it is back in the list', async () => {
    const dialog = await open();
    await act(async () => { fireEvent.click(dialog.getByRole('button', { name: 'Acknowledge' })); });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    rows = [change(1, { acknowledged: true }), change(2)];
    await act(async () => { fireEvent.click(screen.getByTestId('network-changes-show-acknowledged')); });
    await waitFor(() => expect(names()).toEqual(['host-1', 'host-2']));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('of the next change start empty', async () => {
    const first = await open();
    fireEvent.change(first.getByPlaceholderText('Optional acknowledgement notes'), { target: { value: 'for host-1' } });
    fireEvent.click(first.getByRole('button', { name: 'Close' }));
    fireEvent.click(rowAction('Details', 'host-2'));
    expect(within(await screen.findByRole('dialog')).getByPlaceholderText('Optional acknowledgement notes')).toHaveValue('');
  });
});
