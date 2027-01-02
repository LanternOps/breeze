import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { choose, openDetails } from './runListKit';
import ScriptExecutionsPage from './ScriptExecutionsPage';
import { useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';

const { fetchWithAuthMock, showToastMock, claims, ambientOrg } = vi.hoisted(() => ({
  ambientOrg: { current: 'o1' as string | null },
  fetchWithAuthMock: vi.fn(), showToastMock: vi.fn(), claims: { current: { scope: 'partner' } },
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
// jsdom applies no CSS: with the phone cards each row would be there twice.
vi.mock('../shared/list/ListCards', () => ({ ListCards: () => null }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: fetchWithAuthMock,
  getAmbientOrgId: () => ambientOrg.current,
}));
vi.mock('@/lib/authScope', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/authScope')>()),
  useJwtClaims: () => ({ status: 'resolved', claims: claims.current }),
}));
vi.mock('../shared/Toast', () => ({ showToast: showToastMock }));

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const run = (n: number, status: string, over: object = {}) => ({
  id: `e${n}`, scriptId: 's1', scriptName: 'Cleanup', deviceId: `d${n}`, deviceHostname: `pc-${n}`, deviceStatus: 'online',
  status, startedAt: '2026-08-10T10:00:00.000Z', createdAt: '2026-08-10T10:00:00.000Z', ...over,
});
let script: Record<string, unknown>;
let rows: ReturnType<typeof run>[];
let cancel: (id: string) => Response | Promise<Response>;
const cancelled = () => fetchWithAuthMock.mock.calls
  .filter(([url]) => String(url).endsWith('/cancel'))
  .map(([url, init]) => [String(url).split('/')[3], JSON.parse((init as RequestInit).body as string).graceSeconds]);

beforeEach(() => {
  window.location.hash = '';
  showToastMock.mockClear();
  ambientOrg.current = 'o1';
  claims.current = { scope: 'partner' };
  script = { id: 's1', name: 'Cleanup', language: 'bash', category: 'Custom', osTypes: ['linux'], orgId: 'o1', partnerId: 'p1', isSystem: false };
  rows = [run(1, 'running'), run(2, 'running'), run(3, 'queued', { deviceStatus: 'offline', startedAt: null }), run(4, 'completed')];
  cancel = () => json({ success: true });
  fetchWithAuthMock.mockReset();
  fetchWithAuthMock.mockImplementation(async (url: string) => {
    if (url.endsWith('/cancel')) return cancel(url.split('/')[3]!);
    if (url.startsWith('/scripts/s1/executions')) return json({ data: rows, pagination: { total: rows.length } });
    if (url.startsWith('/scripts/executions/')) return json({ ...rows.find((r) => url.endsWith(r.id)), deviceOrgId: 'o2' });
    return json(script);
  });
  useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: 'scripts', action: '*' }, { resource: 'organizations', action: 'read' }] } } as never);
  useOrgStore.setState({ organizations: [{ id: 'o1', name: 'Acme' }, { id: 'o2', name: 'Globex' }] } as never);
});
const show = async () => { render(<ScriptExecutionsPage scriptId="s1" />); await screen.findByTestId('execution-status-e1'); };
const box = (n: number) => screen.getByTestId(`script-runs-table-select-e${n}`) as HTMLInputElement;
const ask = async () => {
  fireEvent.click(screen.getByRole('button', { name: 'Stop runs' }));
  return screen.findByRole('dialog');
};

it('says it when the script has no category', async () => {
  script.category = null;
  await show();
  expect(screen.getByText('No category')).toBeInTheDocument();
});

describe('Stopping several runs at once', () => {
  it('ticks only runs that can still be stopped, and says why the others cannot', async () => {
    await show();
    expect(box(4)).toBeDisabled();
    expect(box(4)).toHaveAttribute('title', 'This run has ended.');
    fireEvent.click(screen.getByTestId('script-runs-table-select-page'));
    expect([1, 2, 3, 4].map((n) => box(n).checked)).toEqual([true, true, true, false]);
    expect(screen.getByTestId('script-runs-bulk')).toHaveTextContent('3 selected');
  });

  it('asks once, with the number, the script, the devices and how many have not started', async () => {
    await show();
    fireEvent.click(screen.getByTestId('script-runs-table-select-page'));
    const dialog = await ask();
    expect(dialog).toHaveTextContent('Stop 3 runs?');
    expect(dialog).toHaveTextContent('Cleanup');
    expect(dialog).toHaveTextContent('Running: 2. Waiting for the device: 1. Device offline: 1.');
    expect(dialog).toHaveTextContent('pc-1, pc-2, pc-3');
    expect(cancelled()).toEqual([]);
  });

  it('says what happens to a run that was not handed out, one that was, and one on an offline device', async () => {
    await show();
    fireEvent.click(screen.getByTestId('script-runs-table-select-page'));
    const dialog = await ask();
    expect(dialog).toHaveTextContent('A run that the device has not received yet will not run.');
    expect(dialog).toHaveTextContent('Otherwise Breeze asks the device to stop it');
    expect(dialog).toHaveTextContent('An offline device is asked if it comes back online within 2 hours.');
  });

  it('the question opens on Cancel: a second Enter stops nothing', async () => {
    const user = userEvent.setup();
    await show();
    fireEvent.click(screen.getByTestId('script-runs-table-select-page'));
    screen.getByRole('button', { name: 'Stop runs' }).focus();
    await user.keyboard('{Enter}');
    const dialog = await screen.findByRole('dialog');
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveFocus());
    await user.keyboard('{Enter}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(cancelled()).toEqual([]);
  });

  it('the question about one run opens on Cancel too', async () => {
    await show();
    await choose('e1', 'Stop');
    const dialog = await screen.findByRole('dialog');
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveFocus());
    expect(dialog).toHaveTextContent('A run that the device has not received yet will not run.');
  });

  it.each(['confirm-stop-runs', 'confirm-force-stop-runs'])('a double click on %s sends each request once', async (button) => {
    await show();
    fireEvent.click(box(1));
    fireEvent.click(box(2));
    await ask();
    const target = screen.getByTestId(button);
    act(() => { target.click(); target.click(); });
    await waitFor(() => expect(showToastMock).toHaveBeenCalledTimes(1));
    expect(cancelled().map(([id]) => id).sort()).toEqual(['e1', 'e2']);
  });

  it('sends one request for each run, says how many were asked, and unticks them', async () => {
    await show();
    fireEvent.click(box(1));
    fireEvent.click(box(3));
    // As a person does: the button has the focus when the question opens.
    screen.getByRole('button', { name: 'Stop runs' }).focus();
    await ask();
    cancel = (id) => { rows = rows.map((r) => (r.id === id ? { ...r, status: 'cancelling' } : r)); return json({ success: true }); };
    fireEvent.click(screen.getByTestId('confirm-stop-runs'));
    await waitFor(() => expect(showToastMock).toHaveBeenCalledWith({ type: 'success', message: 'Stopping Cleanup: Stop requested for 2 runs.' }));
    expect(cancelled().sort()).toEqual([['e1', 5], ['e3', 5]]);
    await waitFor(() => expect(screen.queryByTestId('script-runs-bulk')).toBeNull());
    expect(screen.queryByRole('dialog')).toBeNull();
    // The button that opened the question is gone: the keyboard goes on in the list.
    await waitFor(() => expect(screen.getByTestId('script-runs')).toContainElement(document.activeElement as HTMLElement));
  });

  it('Force stop sends no grace period', async () => {
    await show();
    fireEvent.click(box(1));
    fireEvent.click(box(2));
    await ask();
    fireEvent.click(screen.getByTestId('confirm-force-stop-runs'));
    await waitFor(() => expect(cancelled().sort()).toEqual([['e1', 0], ['e2', 0]]));
  });

  it('says in one message how many did not stop, and why', async () => {
    await show();
    fireEvent.click(screen.getByTestId('script-runs-table-select-page'));
    await ask();
    cancel = (id) => (id === 'e1' ? json({ success: true })
      : id === 'e2' ? json({ error: 'Cannot cancel execution with status: completed' }, 409)
      : json({ error: 'Device is locked' }, 500));
    fireEvent.click(screen.getByTestId('confirm-stop-runs'));
    await waitFor(() => expect(showToastMock).toHaveBeenCalledTimes(1));
    const toast = showToastMock.mock.calls[0]![0] as { type: string; message: string };
    expect(toast.type).toBe('warning');
    expect(toast.message).toContain('Stop requested for 1 run.');
    expect(toast.message).toContain('1 had already ended.');
    expect(toast.message).toMatch(/1 could not be stopped: .+/);
    // What failed can be tried again.
    await waitFor(() => expect(box(3).checked).toBe(true));
  });

  it('is an error when none could be stopped', async () => {
    await show();
    fireEvent.click(box(1));
    await ask();
    cancel = () => json({ error: 'Nope' }, 500);
    fireEvent.click(screen.getByTestId('confirm-stop-runs'));
    await waitFor(() => expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    expect(showToastMock).toHaveBeenCalledTimes(1);
  });

  it('a run that ended while the question was open is not sent, and is counted as ended', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await show();
      fireEvent.click(box(1));
      fireEvent.click(box(2));
      const dialog = await ask();
      rows = rows.map((r) => (r.id === 'e2' ? { ...r, status: 'completed' } : r));
      await act(async () => { await vi.advanceTimersByTimeAsync(2100); });
      expect(screen.getByTestId('execution-status-e2')).toHaveTextContent('Completed');
      // The question keeps what it was asked about.
      expect(dialog).toHaveTextContent('Stop 2 runs?');
      fireEvent.click(screen.getByTestId('confirm-stop-runs'));
      await waitFor(() => expect(showToastMock).toHaveBeenCalledTimes(1));
      expect(cancelled()).toEqual([['e1', 5]]);
      expect((showToastMock.mock.calls[0]![0] as { message: string }).message).toContain('1 had already ended.');
    } finally {
      vi.useRealTimers();
    }
  });

  it('counts by the state in the answer, and a lost connection apart from a refusal', async () => {
    rows = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => run(n, 'running'));
    const answer = (status: string, cancelState: string) => json({ success: true, execution: { status, cancelState } });
    const answersOf: Record<string, () => Response> = {
      e1: () => answer('cancelling', 'requested'),
      e2: () => answer('cancelled', 'confirmed'),
      e3: () => answer('completed', 'unconfirmed'),
      e4: () => answer('running', 'unconfirmed'),
      e5: () => answer('running', 'failed'),
      e6: () => { throw new TypeError('Failed to fetch'); },
      e7: () => json({ error: 'Access to this site denied' }, 403),
      e8: () => json({ error: 'MFA required' }, 403),
    };
    cancel = (id) => answersOf[id]!();
    await show();
    fireEvent.click(screen.getByTestId('script-runs-table-select-page'));
    await ask();
    fireEvent.click(screen.getByTestId('confirm-stop-runs'));
    await waitFor(() => expect(showToastMock).toHaveBeenCalledTimes(1));
    const { type, message } = showToastMock.mock.calls[0]![0] as { type: string; message: string };
    expect(type).toBe('warning');
    expect(message).toContain('Stop requested for 1 run.');
    expect(message).toContain('1 stopped.');
    expect(message).toContain('1 had already ended.');
    expect(message).toContain('1 not confirmed as stopped.');
    expect(message).toContain('3 could not be stopped:');
    expect(message).toContain('the device could not stop the process');
    expect(message).toContain('Access to this site denied');
    expect(message).toContain('MFA required');
    expect(message).toContain('No answer for 1: it may have been asked to stop. Check its status.');
  });

  it('a run that is being stopped by now is not sent again, and is named apart', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await show();
      fireEvent.click(box(1));
      fireEvent.click(box(2));
      await ask();
      rows = rows.map((r) => (r.id === 'e2' ? { ...r, status: 'cancelling' } : r));
      await act(async () => { await vi.advanceTimersByTimeAsync(2100); });
      fireEvent.click(screen.getByTestId('confirm-stop-runs'));
      await waitFor(() => expect(showToastMock).toHaveBeenCalledTimes(1));
      expect(cancelled()).toEqual([['e1', 5]]);
      expect((showToastMock.mock.calls[0]![0] as { message: string }).message).toContain('1 was already being stopped.');
    } finally {
      vi.useRealTimers();
    }
  });

  it('a run that ends while the requests before it are out is looked at again before its own is sent', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      rows = [1, 2, 3, 4, 5, 6].map((n) => run(n, 'running'));
      const open: Array<() => void> = [];
      cancel = () => new Promise<Response>((resolve) => { open.push(() => resolve(json({ success: true }))); });
      await show();
      fireEvent.click(screen.getByTestId('script-runs-table-select-page'));
      await ask();
      fireEvent.click(screen.getByTestId('confirm-stop-runs'));
      await waitFor(() => expect(open).toHaveLength(5));
      rows = rows.map((r) => (r.id === 'e6' ? { ...r, status: 'completed' } : r));
      await act(async () => { await vi.advanceTimersByTimeAsync(2100); });
      await act(async () => { open.forEach((go) => go()); });
      await waitFor(() => expect(showToastMock).toHaveBeenCalledTimes(1));
      expect(cancelled().map(([id]) => id)).not.toContain('e6');
      expect((showToastMock.mock.calls[0]![0] as { message: string }).message).toContain('1 had already ended.');
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([['o1', 'o1'], [null, null]])('with the organization %s at the start, every request keeps it, also once the page is left', async (atStart, pinned) => {
    ambientOrg.current = atStart;
    rows = [1, 2, 3, 4, 5, 6, 7].map((n) => run(n, 'running'));
    const open: Array<() => void> = [];
    cancel = () => new Promise<Response>((resolve) => { open.push(() => resolve(json({ success: true }))); });
    const { unmount } = render(<ScriptExecutionsPage scriptId="s1" />);
    await screen.findByTestId('execution-status-e1');
    fireEvent.click(screen.getByTestId('script-runs-table-select-page'));
    await ask();
    fireEvent.click(screen.getByTestId('confirm-stop-runs'));
    await waitFor(() => expect(open).toHaveLength(5));
    ambientOrg.current = 'o2';
    unmount();
    const listReads = () => fetchWithAuthMock.mock.calls.filter(([url]) => String(url).startsWith('/scripts/s1/executions')).length;
    const before = listReads();
    await act(async () => { open.splice(0).forEach((go) => go()); });
    await waitFor(() => expect(open).toHaveLength(2));
    await act(async () => { open.forEach((go) => go()); });
    await waitFor(() => expect(showToastMock).toHaveBeenCalledTimes(1));
    const sent = fetchWithAuthMock.mock.calls.filter(([url]) => String(url).endsWith('/cancel'));
    expect(sent).toHaveLength(7);
    expect(sent.map(([, init]) => (init as { orgIdOverride?: string | null }).orgIdOverride)).toEqual(Array(7).fill(pinned));
    // Read on another page, so it names the script; and nothing is read for a page that is gone.
    expect(showToastMock).toHaveBeenCalledWith({ type: 'success', message: 'Stopping Cleanup: Stop requested for 7 runs.' });
    expect(listReads()).toBe(before);
  });

  it('a filter that hides a ticked run unticks it: the number is of what is shown', async () => {
    await show();
    fireEvent.click(screen.getByTestId('script-runs-table-select-page'));
    fireEvent.change(screen.getByTestId('script-runs-search'), { target: { value: 'pc-1' } });
    await waitFor(() => expect(screen.getByTestId('script-runs-bulk')).toHaveTextContent('1 selected'));
  });

  it('ticking does not open the details of the run', async () => {
    await show();
    fireEvent.click(box(1));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('is not offered without scripts:execute', async () => {
    useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: 'scripts', action: 'read' }] } } as never);
    await show();
    expect(screen.queryByRole('checkbox')).toBeNull();
  });
});

describe('Whose script and whose run', () => {
  it('the page names the organization of the script and links to it', async () => {
    await show();
    expect(screen.getByRole('link', { name: 'Acme' })).toHaveAttribute('href', '/organizations/o1');
  });

  it('a user of one organization gets the name without a link', async () => {
    claims.current = { scope: 'organization' };
    await show();
    expect(screen.getByTestId('scope-badge')).toHaveTextContent('Acme');
    expect(screen.queryByRole('link', { name: 'Acme' })).toBeNull();
  });

  it('a person without the right to read organizations gets the name without a link', async () => {
    useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: 'scripts', action: '*' }] } } as never);
    await show();
    expect(screen.getByTestId('scope-badge')).toHaveTextContent('Acme');
    expect(screen.queryByRole('link', { name: 'Acme' })).toBeNull();
  });

  it('a partner-wide script says so', async () => {
    script = { ...script, orgId: null };
    await show();
    expect(screen.getByTestId('scope-badge')).toHaveTextContent('Partner-wide');
  });

  it('the details of a run name the organization of its device', async () => {
    await show();
    await openDetails('e1');
    expect(await screen.findByRole('link', { name: 'Globex' })).toHaveAttribute('href', '/organizations/o2');
  });
});
