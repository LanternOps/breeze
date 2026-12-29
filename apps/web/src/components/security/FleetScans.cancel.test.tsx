/** Cancelling a scan that waits, and Refresh, on the Scans tab. */
import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuth, showToast } = vi.hoisted(() => ({ fetchWithAuth: vi.fn(), showToast: vi.fn() }));
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth,
}));
vi.mock('../shared/Toast', () => ({ showToast }));

import { useAuthStore } from '@/stores/auth';
import SecurityScansPage from './SecurityScansPage';
import { answer, deferred, reads, refuse, serve, settle, type Handler } from './readStatesTestKit';
import { parseScansHash } from './scansHash';
import { follow } from './threatFilterTestKit';

const ACTIVE = '/security/scans?state=active';
const ENDED = '/security/scans?state=ended';
const DEVICE = '3f2b8c1e-5a47-4d0e-9c1a-0b7e6d5f4a32';
const signIn = (...actions: string[]) =>
  useAuthStore.setState({ user: { id: 'u1', permissions: actions.map((action) => ({ resource: 'devices', action })) } } as never);

const scan = (id: string, extra: Record<string, unknown> = {}) => ({
  id, deviceId: `dev-${id}`, deviceName: `pc-${id}`, deviceDisplayName: null, orgId: 'o1', orgName: 'Acme', scanType: 'quick',
  status: 'queued', waitingForDevice: false, startedAt: null, finishedAt: null, threatsFound: 0, durationSeconds: null, sweepId: null, ...extra,
});
const list = (rows: () => unknown[]): Handler => () =>
  answer({ data: rows(), pagination: { page: 1, limit: 25, total: rows().length, totalPages: 1 }, asOf: '2026-06-20T10:00:00.000Z' });

let running: unknown[];
let cancel: Handler;
const posts = () => fetchWithAuth.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'POST').map(([url]) => url);
const open = async () => {
  render(<SecurityScansPage />);
  await screen.findByTestId('scan-active-list');
  await settle();
};
const serveAll = () => serve(fetchWithAuth, { [ACTIVE]: list(() => running), [ENDED]: list(() => []), '/security/scans/': (url, init) => cancel(url, init) });

beforeEach(() => {
  window.location.hash = '';
  showToast.mockReset();
  signIn('read', 'execute');
  running = [scan('a'), scan('b', { status: 'running', waitingForDevice: true }), scan('c', { status: 'running' })];
  cancel = () => { running = running.slice(1); return answer({ data: { id: 'a', status: 'cancelled' } }); };
  serveAll();
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('Cancel a scan that waits', () => {
  it('is offered for a queued scan and one the device has not fetched, not for one that runs', async () => {
    await open();
    expect(screen.getByTestId('scan-cancel-a')).toHaveTextContent('Cancel scan');
    expect(screen.getByTestId('scan-cancel-b')).toBeInTheDocument();
    expect(screen.queryByTestId('scan-cancel-c')).toBeNull();
  });

  it('asks first, names the device, says what a started device does, then sends one request and says it worked', async () => {
    await open();
    fireEvent.click(screen.getByTestId('scan-cancel-a'));
    const question = screen.getByTestId('scan-cancel-dialog');
    expect(question).toHaveTextContent('Cancel the scan on pc-a?');
    expect(question).toHaveTextContent('1 device: the scan has not started');
    expect(question).toHaveTextContent('If the device starts it first, it finishes the scan');
    expect(posts()).toEqual([]);

    fireEvent.click(screen.getByTestId('scan-cancel-confirm'));
    await settle();
    expect(posts()).toEqual(['/security/scans/a/cancel']);
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: 'Scan cancelled' }));
    expect(screen.queryByTestId('scan-active-status-a')).toBeNull();
    expect(screen.getByTestId('scan-active-status-b')).toBeInTheDocument();
  });

  it('does nothing when the person keeps the scan', async () => {
    await open();
    fireEvent.click(screen.getByTestId('scan-cancel-a'));
    fireEvent.click(screen.getByRole('button', { name: 'Keep the scan' }));
    expect(screen.queryByTestId('scan-cancel-dialog')).toBeNull();
    expect(posts()).toEqual([]);
  });

  it('takes no second request for a scan while the first is out', async () => {
    const gate = deferred<Response>();
    cancel = () => gate.promise;
    await open();
    fireEvent.click(screen.getByTestId('scan-cancel-a'));
    fireEvent.click(screen.getByTestId('scan-cancel-confirm'));
    await settle();
    expect(screen.getByTestId('scan-cancel-a')).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(screen.getByTestId('scan-cancel-a'));
    expect(screen.queryByTestId('scan-cancel-dialog')).toBeNull();
    await act(async () => { gate.resolve(answer({ data: { id: 'a', status: 'cancelled' } })); });
    await settle();
    expect(posts()).toHaveLength(1);
  });

  it.each([
    ['SCAN_RUNNING', 'The scan is already running on the device and cannot be cancelled.'],
    ['SCAN_FINISHED', 'The scan has already ended.'],
    ['SWEEP_SCAN', 'This scan is part of a sweep. Cancel the sweep instead.'],
  ])('says why the server refused with %s, and reads the scans again', async (code, reason) => {
    cancel = () => answer({ error: 'server words', code }, 409);
    await open();
    const before = reads(fetchWithAuth, ACTIVE);
    fireEvent.click(screen.getByTestId('scan-cancel-a'));
    fireEvent.click(screen.getByTestId('scan-cancel-confirm'));
    await settle();
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: reason }));
    expect(reads(fetchWithAuth, ACTIVE)).toBeGreaterThan(before);
  });

  describe('a scan of a sweep, which the server cancels only with its sweep', () => {
    const SWEEP = '/security/sweeps/sw-1';
    const GROUP = '7c1f9a52-6d0b-4c3e-8a45-1b2c3d4e5f60';
    const withSweep = (read: Handler) => {
      running = [scan('a', { sweepId: 'sw-1' }), scan('c', { status: 'running', sweepId: 'sw-1' })];
      serve(fetchWithAuth, { [ACTIVE]: list(() => running), [ENDED]: list(() => []), [SWEEP]: read, '/security/sweeps/groups/': () => new Promise(() => {}) });
    };

    it.each([['waits', 'a'], ['runs', 'c']])('leads to the group of its sweep, on whatever page of the list that is, when it %s', async (_state, id) => {
      withSweep(() => answer({ data: { id: 'sw-1', groupId: GROUP } }));
      await open();
      expect(screen.queryByTestId(`scan-cancel-${id}`)).toBeNull();
      // The sweep is read when the way is taken, not for every row.
      expect(reads(fetchWithAuth, SWEEP)).toBe(0);
      fireEvent.click(screen.getByTestId(`scan-sweep-${id}`));
      await settle();
      expect(reads(fetchWithAuth, SWEEP)).toBe(1);
      expect(parseScansHash(window.location.hash)).toMatchObject({ tab: 'sweeps', group: GROUP });
      expect(screen.getByTestId('sweep-group-detail')).toBeInTheDocument();
    });

    it('stays here and says so when the sweep cannot be read', async () => {
      withSweep(() => answer({ error: 'boom' }, 500));
      await open();
      fireEvent.click(screen.getByTestId('scan-sweep-a'));
      await settle();
      expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'The sweeps could not be loaded' }));
      expect(screen.getByTestId('scan-active-list')).toBeInTheDocument();
      expect(screen.getByTestId('scan-sweep-a')).not.toHaveAttribute('aria-disabled', 'true');
    });

    it('does not lead away once another filter was chosen meanwhile', async () => {
      const gate = deferred<Response>();
      withSweep(() => gate.promise);
      await open();
      fireEvent.click(screen.getByTestId('scan-sweep-a'));
      follow(`#scans&device=${DEVICE}`);
      await act(async () => { gate.resolve(answer({ data: { id: 'sw-1', groupId: GROUP } })); });
      await settle();
      expect(parseScansHash(window.location.hash).tab).toBe('scans');
    });
  });

  it('is not offered to a person who may not run commands on devices', async () => {
    signIn('read');
    await open();
    expect(screen.getByTestId('scan-active-status-a')).toBeInTheDocument();
    expect(screen.queryByTestId('scan-cancel-a')).toBeNull();
  });
});

it('holds Cancel until the scans have been read again', async () => {
  await open();
  const gate = deferred<void>();
  serve(fetchWithAuth, {
    [ACTIVE]: async (url, init) => { await gate.promise; return list(() => [])(url, init); },
    [ENDED]: list(() => []),
    '/security/scans/': () => answer({ data: { id: 'a', status: 'cancelled' } }),
  });
  fireEvent.click(screen.getByTestId('scan-cancel-a'));
  fireEvent.click(screen.getByTestId('scan-cancel-confirm'));
  await settle();
  expect(screen.getByTestId('scan-cancel-a')).toHaveAttribute('aria-disabled', 'true');
  await act(async () => { gate.resolve(); });
  await waitFor(() => expect(screen.queryByTestId('scan-cancel-a')).toBeNull());
});

it('takes no action on the scans of the former filter while those of the new one are read', async () => {
  await open();
  fireEvent.click(screen.getByTestId('scan-cancel-a'));
  const gate = deferred<void>();
  serve(fetchWithAuth, {
    [ACTIVE]: async (url, init) => { if (url.includes('deviceId=')) { await gate.promise; return list(() => [scan('z')])(url, init); } return list(() => running)(url, init); },
    [ENDED]: list(() => []),
  });
  follow(`#scans&device=${DEVICE}`);
  await settle();
  // The question was about a scan of the former list.
  expect(screen.queryByTestId('scan-cancel-dialog')).toBeNull();
  expect(screen.getByTestId('scan-cancel-a')).toHaveAttribute('aria-disabled', 'true');
  fireEvent.click(screen.getByTestId('scan-cancel-a'));
  expect(screen.queryByTestId('scan-cancel-dialog')).toBeNull();
  await act(async () => { gate.resolve(); });
  await settle();
  fireEvent.click(screen.getByTestId('scan-cancel-z'));
  expect(screen.getByTestId('scan-cancel-dialog')).toHaveTextContent('pc-z');
});

describe('Refresh of the Scans tab', () => {
  it('reads both lists again and shows that it does', async () => {
    await open();
    const [active, ended] = [reads(fetchWithAuth, ACTIVE), reads(fetchWithAuth, ENDED)];
    const gate = deferred<void>();
    serve(fetchWithAuth, { [ACTIVE]: async (url, init) => { await gate.promise; return list(() => [scan('new')])(url, init); }, [ENDED]: list(() => []) });
    fireEvent.click(screen.getByTestId('scan-refresh'));
    await waitFor(() => expect(reads(fetchWithAuth, ACTIVE)).toBe(1));
    expect(reads(fetchWithAuth, ENDED)).toBe(1);
    expect([active, ended]).toEqual([1, 1]);
    expect(screen.getByTestId('scan-refresh')).toHaveAttribute('aria-busy', 'true');
    // The rows stay meanwhile.
    expect(screen.getByTestId('scan-active-status-a')).toBeInTheDocument();
    await act(async () => { gate.resolve(); });
    expect(await screen.findByTestId('scan-active-status-new')).toBeInTheDocument();
    expect(screen.getByTestId('scan-refresh')).not.toHaveAttribute('aria-busy');
  });

  it('stops showing work when the read fails', async () => {
    await open();
    serve(fetchWithAuth, { [ACTIVE]: () => answer({}, 500), [ENDED]: () => answer({}, 500) });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    fireEvent.click(screen.getByTestId('scan-refresh'));
    await settle();
    expect(screen.getByTestId('scan-refresh')).not.toHaveAttribute('aria-busy');
    expect(screen.getByTestId('security-scan-active-stale')).toBeInTheDocument();
    // Pressed again beside the notice, it shows its work as well.
    serve(fetchWithAuth, { '/security/scans': () => new Promise(() => {}) });
    fireEvent.click(screen.getByTestId('scan-refresh'));
    await settle();
    expect(screen.getByTestId('scan-refresh')).toHaveAttribute('aria-busy', 'true');
  });

  it('is not offered after a refusal', async () => {
    serve(fetchWithAuth, { [ACTIVE]: refuse, [ENDED]: refuse });
    render(<SecurityScansPage />);
    expect(await screen.findByTestId('security-scan-manager-denied')).toBeInTheDocument();
    expect(screen.queryByTestId('scan-refresh')).toBeNull();
  });
});
