import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import ScriptExecutionsPage from './ScriptExecutionsPage';
import { useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';

const { fetchWithAuthMock, showToastMock, claims } = vi.hoisted(() => ({
  fetchWithAuthMock: vi.fn(), showToastMock: vi.fn(), claims: { current: { scope: 'partner' } },
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: fetchWithAuthMock,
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
  useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: 'scripts', action: '*' }] } } as never);
  useOrgStore.setState({ organizations: [{ id: 'o1', name: 'Acme' }, { id: 'o2', name: 'Globex' }] } as never);
});
const show = async () => { render(<ScriptExecutionsPage scriptId="s1" />); await screen.findByTestId('execution-status-e1'); };
const box = (n: number) => screen.getByTestId(`script-runs-select-e${n}`) as HTMLInputElement;
const ask = async () => {
  fireEvent.click(screen.getByRole('button', { name: 'Stop runs' }));
  return screen.findByRole('dialog');
};

describe('Stopping several runs at once', () => {
  it('ticks only runs that can still be stopped, and says why the others cannot', async () => {
    await show();
    expect(box(4)).toBeDisabled();
    expect(box(4)).toHaveAttribute('title', 'This run has ended.');
    fireEvent.click(screen.getByTestId('script-runs-select-page'));
    expect([1, 2, 3, 4].map((n) => box(n).checked)).toEqual([true, true, true, false]);
    expect(screen.getByTestId('script-runs-bulk')).toHaveTextContent('3 selected');
  });

  it('asks once, with the number, the script, the devices and how many have not started', async () => {
    await show();
    fireEvent.click(screen.getByTestId('script-runs-select-page'));
    const dialog = await ask();
    expect(dialog).toHaveTextContent('Stop 3 runs?');
    expect(dialog).toHaveTextContent('Cleanup');
    expect(dialog).toHaveTextContent('Running: 2. Not started yet: 1. Device offline: 1.');
    expect(dialog).toHaveTextContent('pc-1, pc-2, pc-3');
    expect(cancelled()).toEqual([]);
  });

  it('sends one request for each run, says how many were asked, and unticks them', async () => {
    await show();
    fireEvent.click(box(1));
    fireEvent.click(box(3));
    await ask();
    cancel = (id) => { rows = rows.map((r) => (r.id === id ? { ...r, status: 'cancelling' } : r)); return json({ success: true }); };
    fireEvent.click(screen.getByTestId('confirm-stop-runs'));
    await waitFor(() => expect(showToastMock).toHaveBeenCalledWith({ type: 'success', message: 'Stop requested for 2 runs.' }));
    expect(cancelled().sort()).toEqual([['e1', 5], ['e3', 5]]);
    await waitFor(() => expect(screen.queryByTestId('script-runs-bulk')).toBeNull());
    expect(screen.queryByRole('dialog')).toBeNull();
    // The button that opened the question is gone: the keyboard goes on at the list.
    await waitFor(() => expect(screen.getByTestId('script-runs-table')).toHaveFocus());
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
    fireEvent.click(screen.getByTestId('script-runs-select-page'));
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

  it('a filter that hides a ticked run unticks it: the number is of what is shown', async () => {
    await show();
    fireEvent.click(screen.getByTestId('script-runs-select-page'));
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'pc-1' } });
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

  it('a partner-wide script says so', async () => {
    script = { ...script, orgId: null };
    await show();
    expect(screen.getByTestId('scope-badge')).toHaveTextContent('Partner-wide');
  });

  it('the details of a run name the organization of its device', async () => {
    await show();
    fireEvent.click(within(screen.getByTestId('execution-status-e1').closest('tr')!).getByTitle('View details'));
    expect(await screen.findByRole('link', { name: 'Globex' })).toHaveAttribute('href', '/organizations/o2');
  });
});
