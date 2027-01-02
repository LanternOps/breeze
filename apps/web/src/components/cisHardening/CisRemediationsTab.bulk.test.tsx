// Several requests decided with one question; each keeps its own result (#14905).
import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('@/stores/auth', () => ({
  fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a),
  useAuthStore: (selector: (s: { user: null }) => unknown) => selector({ user: null }),
  registerOrgIdProvider: vi.fn(),
}));
const showToast = vi.hoisted(() => vi.fn());
vi.mock('../shared/Toast', () => ({ showToast: (...a: unknown[]) => showToast(...a) }));
const may = vi.hoisted(() => ({ execute: true }));
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => may.execute }) }));

import { useOrgStore } from '../../stores/orgStore';
import CisRemediationsTab from './CisRemediationsTab';

type Row = { id: string; checkId: string; deviceId: string; status: string; approvalStatus: string; action: string };
const request = (id: string, checkId: string, deviceId: string, over: Partial<Row> = {}) => ({
  id, orgId: 'org-1', checkId, deviceId, baselineId: null, baselineName: null, action: 'apply', status: 'pending_approval', approvalStatus: 'pending',
  requestedBy: 'u9', createdAt: '2026-10-01T00:00:00.000Z', executedAt: null, deviceHostname: `host-${deviceId}`, details: { reason: 'Audit 7' }, ...over,
});
let server: ReturnType<typeof request>[];
let answers: Array<() => Response | Promise<Response>>;
const json = (body: unknown, status = 200) => ({ ok: status < 400, status, statusText: 'X', json: async () => body }) as unknown as Response;
const sent = () => fetchWithAuth.mock.calls.filter(([url]) => url === '/cis/remediate/approve').map(([, init]) => JSON.parse(String((init as RequestInit).body)));
const approve = (ids: string[], more: object = {}) => () => {
  server = server.map((r) => (ids.includes(r.id) ? { ...r, status: 'queued', approvalStatus: 'approved' } : r));
  return json({ approved: true, queued: ids.length, actionIds: ids, skippedIds: [], ...more });
};

beforeEach(() => {
  window.location.hash = '';
  useOrgStore.setState({ currentOrgId: 'org-1', allOrgs: false, organizationsLoaded: true, error: null, organizations: [{ id: 'org-1', name: 'Acme' }] } as never);
  may.execute = true;
  server = [request('a', '1.1.1', 'd1'), request('b', '1.1.1', 'd2'), request('c', '2.2.2', 'd2'), request('q', '3.3.3', 'd3', { status: 'queued', approvalStatus: 'approved' })];
  answers = [];
  showToast.mockReset();
  fetchWithAuth.mockReset();
  fetchWithAuth.mockImplementation(async (url: string) => (url === '/cis/remediate/approve'
    ? answers.shift()!()
    : json({ data: server, pagination: { total: server.length } })));
});

const box = (id: string) => screen.queryByTestId(`cis-remediation-select-${id}`) as HTMLInputElement;
const row = (id: string) => screen.getByTestId(`cis-remediation-row-${id}`);
const open = async () => { render(<CisRemediationsTab refreshKey={0} />); await screen.findByTestId('cis-remediation-row-a'); };
const tick = (...ids: string[]) => { for (const id of ids) fireEvent.click(box(id)); };
const press = (what: 'approve' | 'reject') => fireEvent.click(screen.getByTestId(`cis-remediations-bulk-action-${what}`));
const confirm = () => fireEvent.click(screen.getByTestId('cis-remediation-decision-confirm'));
const settled = async () => {
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  await waitFor(() => expect(screen.getByRole('table').closest('[aria-busy]')).toHaveAttribute('aria-busy', 'false'));
};
const ticked = () => server.map((r) => r.id).filter((id) => box(id)?.checked);

describe('deciding several CIS requests', () => {
  it('has no boxes for a person who may not decide', async () => {
    may.execute = false;
    await open();
    expect(screen.queryByRole('checkbox')).toBeNull();
  });

  it('ticks only requests that wait, also with the box for the page', async () => {
    await open();
    expect(box('q')).toBeDisabled();
    expect(box('q')).toHaveAttribute('title', 'Only requests that wait for approval can be selected');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select all on this page' }));
    expect(ticked()).toEqual(['a', 'b', 'c']);
    expect(screen.getByTestId('cis-remediations-bulk-count')).toHaveTextContent('3 selected');
  });

  it('asks once, with the number of devices and the checks, and approves all in one request with the note', async () => {
    answers = [approve(['a', 'b', 'c'])];
    await open();
    tick('a', 'b', 'c');
    press('approve');
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent('Approve 3 requests?');
    expect(dialog).toHaveTextContent('This queues the CIS changes for 2 devices.');
    expect(within(dialog).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['1.1.1 2 devices', '2.2.2 1 device']);
    expect(screen.getByTestId('cis-remediation-decision-reason')).toHaveTextContent('Audit 7');
    expect(sent()).toEqual([]);
    fireEvent.change(screen.getByTestId('cis-remediation-decision-note'), { target: { value: ' window agreed ' } });
    confirm();
    await settled();
    expect(sent()).toEqual([{ actionIds: ['a', 'b', 'c'], approved: true, note: 'window agreed' }]);
    expect(showToast.mock.calls).toEqual([[expect.objectContaining({ type: 'success', message: '3 requests approved and queued.' })]]);
    await waitFor(() => expect(screen.queryByTestId('cis-remediations-bulk')).toBeNull());
  });

  it('rejects several', async () => {
    answers = [() => json({ approved: false, rejected: 2, actionIds: ['a', 'b'], skippedIds: [] })];
    await open();
    tick('a', 'b');
    press('reject');
    expect(screen.getByRole('dialog')).toHaveTextContent('Reject 2 requests?');
    expect(screen.getByRole('dialog')).toHaveTextContent('Nothing will run on them.');
    confirm();
    await settled();
    expect(sent()).toEqual([{ actionIds: ['a', 'b'], approved: false }]);
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: '2 requests rejected.' }));
  });

  it('keeps one that could not be queued ticked, with its reason, and counts the rest', async () => {
    answers = [approve(['a'], { failedActionIds: ['b'] }), approve(['b'])];
    await open();
    tick('a', 'b');
    press('approve');
    confirm();
    await settled();
    expect(showToast.mock.calls).toEqual([[expect.objectContaining({ type: 'warning', message: '1 of 2 requests approved and queued.' })]]);
    await waitFor(() => expect(ticked()).toEqual(['b']));
    expect(row('b')).toHaveTextContent('Could not be queued.');
    expect(row('a')).not.toHaveTextContent('Could not be queued.');

    press('approve');
    confirm();
    await settled();
    expect(sent()[1].actionIds).toEqual(['b']);
    expect(row('b')).not.toHaveTextContent('Could not be queued.');
  });

  it('says on its row that one was decided by somebody else meanwhile', async () => {
    answers = [() => {
      server = server.map((r) => (r.id === 'b' ? { ...r, status: 'cancelled', approvalStatus: 'rejected' } : r));
      return approve(['a'], { skippedIds: ['b'] })();
    }];
    await open();
    tick('a', 'b');
    press('approve');
    confirm();
    await settled();
    expect(row('b')).toHaveTextContent('It no longer waits for approval.');
    await waitFor(() => expect(ticked()).toEqual([]));
  });

  it('says it above the list when the re-read leaves that request out', async () => {
    answers = [() => {
      server = [request('c', '2.2.2', 'd2')];
      return json({ approved: true, queued: 1, actionIds: ['a'], skippedIds: ['b'] });
    }];
    window.location.hash = '#remediations&status=pending_approval';
    await open();
    tick('a', 'b');
    press('approve');
    confirm();
    await settled();
    await waitFor(() => expect(screen.queryByTestId('cis-remediation-row-b')).toBeNull());
    const gone = screen.getByTestId('cis-remediations-refused');
    expect(gone).toHaveTextContent('1.1.1, host-d2: It no longer waits for approval.');
    fireEvent.click(within(gone).getByRole('button', { name: 'Close' }));
    expect(screen.queryByTestId('cis-remediations-refused')).toBeNull();
  });

  it('takes a reason away when it is no longer true', async () => {
    answers = [approve(['a'], { failedActionIds: ['b'] })];
    const { rerender } = render(<CisRemediationsTab refreshKey={0} />);
    await screen.findByTestId('cis-remediation-row-a');
    tick('a', 'b');
    press('approve');
    confirm();
    await settled();
    expect(row('b')).toHaveTextContent('Could not be queued.');
    server = server.map((r) => (r.id === 'b' ? { ...r, status: 'queued', approvalStatus: 'approved' } : r));
    rerender(<CisRemediationsTab refreshKey={1} />);
    await waitFor(() => expect(row('b')).not.toHaveTextContent('Could not be queued.'));
  });

  it('gives a single refused request its reason too', async () => {
    answers = [() => json({ error: 'site', deniedActionIds: ['a'] }, 403)];
    await open();
    tick('a');
    press('approve');
    confirm();
    await settled();
    expect(row('a')).toHaveTextContent('The device is outside your sites.');
    expect(ticked()).toEqual(['a']);
    expect(showToast.mock.calls).toEqual([[expect.objectContaining({ type: 'error', message: 'The device is outside your sites.' })]]);
  });

  it('sends the rest when the server refuses the whole list because of one', async () => {
    answers = [() => json({ error: 'not found', missingIds: ['b'] }, 404), approve(['a', 'c'])];
    await open();
    tick('a', 'b', 'c');
    press('approve');
    confirm();
    await settled();
    expect(sent().map((body) => body.actionIds)).toEqual([['a', 'b', 'c'], ['a', 'c']]);
    expect(showToast.mock.calls).toEqual([[expect.objectContaining({ type: 'warning', message: '2 of 3 requests approved and queued.' })]]);
    await waitFor(() => expect(ticked()).toEqual(['b']));
    expect(row('b')).toHaveTextContent('The request was not found');
  });

  it('keeps the question, its note and every tick when nothing was sent', async () => {
    answers = [() => json({ error: 'rolled back' }, 500)];
    await open();
    tick('a', 'b');
    press('approve');
    fireEvent.change(screen.getByTestId('cis-remediation-decision-note'), { target: { value: 'typed' } });
    confirm();
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    expect(screen.getByTestId('cis-remediation-decision-note')).toHaveValue('typed');
    expect(ticked()).toEqual(['a', 'b']);
  });

  it('offers no approval of a rollback, which the server refuses, and leaves it out of several', async () => {
    server = [request('a', '1.1.1', 'd1'), request('r', '2.2.2', 'd2', { action: 'rollback' })];
    answers = [approve(['a'])];
    await open();
    expect(screen.getByTestId('cis-remediation-approve-r')).toBeDisabled();
    expect(screen.getByTestId('cis-remediation-approve-r')).toHaveAttribute('title', 'A rollback cannot be approved, only rejected.');
    expect(screen.getByTestId('cis-remediation-reject-r')).toBeEnabled();
    tick('r');
    expect(screen.getByTestId('cis-remediations-bulk-action-approve')).toHaveAttribute('aria-disabled', 'true');
    tick('a');
    press('approve');
    confirm();
    await settled();
    expect(sent()[0].actionIds).toEqual(['a']);
  });

  it('drops the ticks and the question with the organization', async () => {
    await open();
    tick('a');
    press('approve');
    act(() => useOrgStore.setState({ currentOrgId: 'org-2', organizations: [{ id: 'org-1', name: 'Acme' }, { id: 'org-2', name: 'Globex' }] } as never));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.queryByTestId('cis-remediations-bulk')).toBeNull();
    // Back again: the former question, and its rows, do not return.
    act(() => useOrgStore.setState({ currentOrgId: 'org-1' } as never));
    await settled();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('does not bring the question back with the organization, nor what came of it', async () => {
    let answer!: (r: Response) => void;
    answers = [() => new Promise<Response>((resolve) => { answer = resolve; })];
    await open();
    tick('a', 'b');
    press('approve');
    confirm();
    const go = (currentOrgId: string) => act(() => useOrgStore.setState({ currentOrgId, organizations: [{ id: 'org-1', name: 'Acme' }, { id: 'org-2', name: 'Globex' }] } as never));
    go('org-2');
    await settled();
    await act(async () => answer(json({ approved: true, queued: 1, actionIds: ['a'], skippedIds: [], failedActionIds: ['b'] })));
    expect(row('b')).not.toHaveTextContent('Could not be queued.');
    go('org-1');
    await settled();
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
