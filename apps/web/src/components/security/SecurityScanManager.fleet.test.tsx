/** The scans page reads the scans of all devices: by pages, filtered, and again while it is open. */
import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth,
}));

import { useAuthStore } from '@/stores/auth';
import SecurityScansPage from './SecurityScansPage';
import { parseScansHash } from './scansHash';
import { answer, FAULTS, reads, refuse, serve, type Handler } from './readStatesTestKit';

const ACTIVE = '/security/scans?state=active';
const ENDED = '/security/scans?state=ended';
const DEVICE = '3f2b8c1e-5a47-4d0e-9c1a-0b7e6d5f4a32';
const AS_OF = '2026-06-20T10:00:00.000Z';

const scan = (n: number, status = 'completed', extra: Record<string, unknown> = {}) => ({
  id: `s${n}`, deviceId: `dev-${n}`, deviceName: `pc-${n}`, deviceDisplayName: null, orgId: 'o1', orgName: 'Acme', scanType: 'quick', status,
  waitingForDevice: false, startedAt: '2026-06-20T00:00:00Z', finishedAt: null, threatsFound: 0, durationSeconds: 3, ...extra,
});
/** Serves the pages of `rows()`, as the endpoint does. */
const pages = (rows: () => unknown[], asOf = AS_OF): Handler => (url) => {
  const query = new URL(url, 'http://x').searchParams;
  const [page, limit] = [Number(query.get('page') ?? 1), Number(query.get('limit'))];
  const all = rows();
  return answer({
    data: all.slice((page - 1) * limit, page * limit),
    pagination: { page, limit, total: all.length, totalPages: Math.max(1, Math.ceil(all.length / limit)) },
    asOf: query.get('asOf') ?? asOf,
  });
};
const options: Handler = () => answer({
  data: [{ id: DEVICE, hostname: 'pc-far', displayName: null, osType: 'windows', status: 'online', siteId: 's', orgId: 'o1' }],
  page: { hasMore: false, nextCursor: null, total: 1, limit: 50 },
});
const many = (count: number) => Array.from({ length: count }, (_, i) => scan(i + 1));
const history = () => screen.getByTestId('scan-history-table');
/** The device's link in the table; the cards of a narrow screen hold it too. */
const inHistory = (name: string) => waitFor(() => within(history()).getByRole('link', { name }));
const lastRead = (prefix: string) => String(fetchWithAuth.mock.calls.filter(([url]) => String(url).startsWith(prefix)).at(-1)![0]);

let visibility: DocumentVisibilityState;
beforeEach(() => {
  window.location.hash = '';
  visibility = 'visible';
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('Scans of all devices', () => {
  it('shows the scans of devices past the first ones, by pages with the total, and reads no device on its own', async () => {
    serve(fetchWithAuth, { [ACTIVE]: pages(() => []), [ENDED]: pages(() => many(60)), '/devices/options': options });
    render(<SecurityScansPage />);
    expect(await screen.findByTestId('scan-history-pager-range')).toHaveTextContent('60');
    expect(within(history()).getByRole('link', { name: 'pc-1' })).toHaveAttribute('href', '/devices/dev-1');

    fireEvent.click(screen.getByTestId('scan-history-pager-last'));
    expect(await within(history()).findByRole('link', { name: 'pc-60' })).toBeInTheDocument();
    expect(window.location.hash).toContain('page=3');
    // The later page is of the list as it was when the first one was read.
    expect(new URL(lastRead(ENDED), 'http://x').searchParams.get('asOf')).toBe(AS_OF);
    expect(screen.getByTestId('scan-history-as-of')).toBeInTheDocument();
    expect(reads(fetchWithAuth, '/security/status')).toBe(0);
    expect(reads(fetchWithAuth, '/security/scans/')).toBe(0);

    fireEvent.click(screen.getByTestId('scan-history-pager-first'));
    expect(await within(history()).findByRole('link', { name: 'pc-1' })).toBeInTheDocument();
    expect(window.location.hash).toBe('#scans');
    expect(lastRead(ENDED)).not.toContain('asOf');
  });

  it('shows every running scan: the total, its device as a link, and the ones past the first page', async () => {
    serve(fetchWithAuth, { [ACTIVE]: pages(() => many(30).map((row) => ({ ...row, status: 'running' }))), [ENDED]: pages(() => []), '/devices/options': options });
    render(<SecurityScansPage />);
    expect(await screen.findByTestId('scan-active-total')).toHaveTextContent('30');
    const active = screen.getByTestId('scan-active-list');
    expect(within(active).getByRole('link', { name: 'pc-1' })).toHaveAttribute('href', '/devices/dev-1');
    fireEvent.click(screen.getByTestId('scan-active-pager-next'));
    expect(await within(active).findByRole('link', { name: 'pc-30' })).toBeInTheDocument();
    expect(window.location.hash).toContain('active=2');
  });

  it('takes filters and page from the address, and writes them there', async () => {
    window.location.hash = `#scans&state=ended&device=${DEVICE}&page=2&asOf=${encodeURIComponent(AS_OF)}`;
    serve(fetchWithAuth, { [ACTIVE]: pages(() => []), [ENDED]: pages(() => many(60)), '/devices/options': options });
    render(<SecurityScansPage />);
    expect(await inHistory('pc-26')).toBeInTheDocument();
    const query = new URL(lastRead(ENDED), 'http://x').searchParams;
    expect([query.get('deviceId'), query.get('page'), query.get('asOf')]).toEqual([DEVICE, '2', AS_OF]);
    expect(screen.queryByTestId('scan-active-list')).toBeNull();
    expect(await screen.findByTestId('scan-filter-device')).toHaveTextContent('pc-far');

    fireEvent.click(screen.getByTestId('scan-filter-device-clear'));
    await waitFor(() => expect(window.location.hash).toBe('#scans&state=ended'));
    fireEvent.change(screen.getByTestId('scan-filter-state'), { target: { value: 'active' } });
    await waitFor(() => expect(window.location.hash).toBe('#scans&state=active'));
    expect(await screen.findByTestId('scan-active-list')).toBeInTheDocument();
    expect(screen.queryByTestId('scan-history-table')).toBeNull();

    fireEvent.click(screen.getByTestId('scan-filter-device'));
    fireEvent.click(await screen.findByRole('radio', { name: /pc-far/ }));
    await waitFor(() => expect(window.location.hash).toBe(`#scans&state=active&device=${DEVICE}`));
  });

  it('leads from pages that are gone to the last ones, for both lists at once', async () => {
    window.location.hash = '#scans&page=9&active=9';
    let open = () => {};
    const gate = new Promise<void>((resolve) => { open = resolve; });
    const [active, ended] = [pages(() => many(30).map((row, i) => scan(i + 100, 'running'))), pages(() => many(60))];
    serve(fetchWithAuth, {
      [ACTIVE]: async (url, init) => { await gate; return active(url, init); },
      [ENDED]: async (url, init) => { await gate; return ended(url, init); },
      '/devices/options': options,
    });
    render(<SecurityScansPage />);
    await waitFor(() => expect(lastRead(ENDED)).toContain('page=9'));
    const entries = window.history.length;
    await act(async () => { open(); await gate; });
    await inHistory('pc-60');
    expect(await screen.findByTestId('scan-active-status-s129')).toBeInTheDocument();
    const { page, active: activePage } = parseScansHash(window.location.hash).view!;
    expect([page, activePage]).toEqual([3, 2]);
    // The pages that are gone keep no entry: Back would only lead here again.
    expect(window.history.length).toBe(entries);
  });

  it('Back leads to the page and the filters before', async () => {
    serve(fetchWithAuth, { [ACTIVE]: pages(() => []), [ENDED]: pages(() => many(60)), '/devices/options': options });
    render(<SecurityScansPage />);
    await inHistory('pc-1');
    fireEvent.click(screen.getByTestId('scan-history-pager-next'));
    await inHistory('pc-26');
    fireEvent.change(screen.getByTestId('scan-filter-state'), { target: { value: 'ended' } });
    await inHistory('pc-1');
    act(() => window.history.back());
    await inHistory('pc-26');
    expect(screen.getByTestId('scan-filter-state')).toHaveValue('all');
    expect(new URL(lastRead(ENDED), 'http://x').searchParams.get('asOf')).toBe(AS_OF);
    act(() => window.history.back());
    await inHistory('pc-1');
    act(() => window.history.forward());
    await inHistory('pc-26');
  });

  it('says that nothing fits the device, not that nothing was ever scanned', async () => {
    window.location.hash = `#scans&device=${DEVICE}`;
    serve(fetchWithAuth, { [ACTIVE]: pages(() => []), [ENDED]: pages(() => []), '/devices/options': options });
    render(<SecurityScansPage />);
    expect(await screen.findByText('No ended scans on this device.')).toBeInTheDocument();
    expect(screen.getByText('No active scans on this device.')).toBeInTheDocument();
    expect(screen.queryByText('No scan history yet.')).toBeNull();
  });

  it.each(FAULTS)('says which part could not be read after %s, and reads it again on Retry', async (_name, fault) => {
    const routes: Record<string, Handler> = { [ACTIVE]: fault, [ENDED]: pages(() => many(1)), '/devices/options': options };
    serve(fetchWithAuth, routes);
    render(<SecurityScansPage />);
    const retry = await screen.findByTestId('security-scan-active-error-retry');
    expect(await within(await screen.findByTestId('scan-history-table')).findByRole('link', { name: 'pc-1' })).toBeInTheDocument();
    expect(screen.queryByText('No active scans.')).toBeNull();
    routes[ACTIVE] = pages(() => [scan(7, 'running')]);
    fireEvent.click(retry);
    expect(await screen.findByTestId('scan-active-status-s7')).toBeInTheDocument();
  });

  it.each([
    ['who may not start one sees them without the form to start one', 'read', false],
    ['who may start one has the form', 'execute', true],
  ])('a person %s', async (_name, action, offered) => {
    useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: 'devices', action }] } } as never);
    serve(fetchWithAuth, { [ACTIVE]: pages(() => []), [ENDED]: pages(() => many(1)), '/devices/options': options });
    render(<SecurityScansPage />);
    await inHistory('pc-1');
    expect(screen.queryByTestId('scan-start') !== null).toBe(offered);
    expect(screen.queryByRole('button', { name: 'Start scan' }) !== null).toBe(offered);
    expect(reads(fetchWithAuth, '/devices/options')).toBe(offered ? 1 : 0);
  });

  it('a refusal says that access is missing', async () => {
    serve(fetchWithAuth, { [ACTIVE]: refuse, [ENDED]: refuse, '/devices/options': options });
    render(<SecurityScansPage />);
    expect(await screen.findByTestId('security-scan-manager-denied')).toBeInTheDocument();
  });
});

describe('The failed scans of a sweep', () => {
  const SWEEP = '7c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f';
  const LINK = `#scans&scans.failedOf=${SWEEP}`;
  const query = (prefix: string) => new URL(lastRead(prefix), 'http://x').searchParams;
  const failed = (count: number) => Array.from({ length: count }, (_, i) => scan(i + 1, 'failed', { sweepId: SWEEP }));
  /** As the endpoint: the sweep's failed scans, or those of everything. */
  const ended: Handler = (url, init) => pages(() => (url.includes('sweepId=') ? failed(30) : many(60)))(url, init);
  const routes = { [ACTIVE]: pages(() => []), [ENDED]: ended, '/devices/options': options };

  it('open from a link: only they are asked for and shown, and the page says so', async () => {
    window.location.hash = LINK;
    serve(fetchWithAuth, routes);
    render(<SecurityScansPage />);
    await inHistory('pc-1');
    expect(screen.getByTestId('scan-failed-of-sweep')).toHaveTextContent('Only the failed scans of one sweep. Devices removed since then are not listed.');
    expect([query(ENDED).get('sweepId'), query(ENDED).get('status')]).toEqual([SWEEP, 'failed']);
    expect(screen.getByTestId('scan-history-total')).toHaveTextContent('30');
    // Nothing else was ever asked for, and the running scans, which have not failed, are not there.
    expect(fetchWithAuth.mock.calls.filter(([url]) => String(url).startsWith('/security/scans?') && !String(url).includes(SWEEP))).toEqual([]);
    expect(screen.queryByTestId('scan-active-list')).toBeNull();
    expect(screen.queryByTestId('scan-filter-state')).toBeNull();
  });

  it('keep to the sweep on a later page, and "Show all scans" leads to all from their first page', async () => {
    window.location.hash = LINK;
    serve(fetchWithAuth, routes);
    render(<SecurityScansPage />);
    await inHistory('pc-1');
    fireEvent.click(screen.getByTestId('scan-history-pager-next'));
    await inHistory('pc-26');
    expect([query(ENDED).get('page'), query(ENDED).get('sweepId')]).toEqual(['2', SWEEP]);

    fireEvent.click(screen.getByRole('button', { name: 'Show all scans' }));
    await waitFor(() => expect(screen.getByTestId('scan-history-total')).toHaveTextContent('60'));
    expect(window.location.hash).toBe('#scans');
    expect([query(ENDED).get('page'), query(ENDED).get('sweepId'), query(ENDED).get('status')]).toEqual([null, null, null]);
    expect(screen.getByTestId('scan-active-list')).toBeInTheDocument();
    expect(screen.queryByTestId('scan-failed-of-sweep')).toBeNull();
  });

  it('say that none is left, not that nothing was ever scanned', async () => {
    window.location.hash = LINK;
    serve(fetchWithAuth, { ...routes, [ENDED]: pages(() => []) });
    render(<SecurityScansPage />);
    expect(await screen.findByText('This sweep has no failed scans to show.')).toBeInTheDocument();
    expect(screen.queryByText('No scan history yet.')).toBeNull();
  });

  it('of one device say that it has none, not that the sweep has none', async () => {
    window.location.hash = `#scans&device=${DEVICE}&scans.failedOf=${SWEEP}`;
    serve(fetchWithAuth, { ...routes, [ENDED]: pages(() => []) });
    render(<SecurityScansPage />);
    expect(await screen.findByText('This device has no failed scan of this sweep to show.')).toBeInTheDocument();
    expect(query(ENDED).get('deviceId')).toBe(DEVICE);
    expect(screen.queryByText('This sweep has no failed scans to show.')).toBeNull();
  });

  it('"Show all scans" keeps the place of a keyboard user at the list', async () => {
    window.location.hash = LINK;
    serve(fetchWithAuth, routes);
    render(<SecurityScansPage />);
    const button = await screen.findByRole('button', { name: 'Show all scans' });
    button.focus();
    fireEvent.click(button);
    await waitFor(() => expect(screen.queryByTestId('scan-failed-of-sweep')).toBeNull());
    expect(screen.getByTestId('scan-lists')).toHaveFocus();
  });

  it('give way to all scans when a new one starts, so that it is seen', async () => {
    window.location.hash = LINK;
    useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: 'devices', action: 'execute' }] } } as never);
    serve(fetchWithAuth, { ...routes, [ACTIVE]: pages(() => [scan(7, 'queued')]), '/security/scan/': () => answer({ id: 's7' }) });
    render(<SecurityScansPage />);
    await inHistory('pc-1');
    fireEvent.click(await screen.findByText('pc-far'));
    fireEvent.click(screen.getByRole('button', { name: 'Start scan' }));
    expect(await screen.findByTestId('scan-active-status-s7')).toBeInTheDocument();
    expect(window.location.hash).toBe('#scans');
  });

  const OTHER = '8d2e3f4a-5b6c-4d7e-8f90-1b2c3d4e5f60';
  const go = (hash: string) => act(async () => {
    window.history.pushState(null, '', hash);
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  });

  it.each([
    ['all scans to a sweep', '#scans', LINK],
    ['a sweep to all scans', LINK, '#scans'],
    ['one sweep to another', LINK, `#scans&scans.failedOf=${OTHER}`],
  ])('from %s: the former rows go while the new ones are read', async (_name, from, to) => {
    window.location.hash = from;
    let held = false;
    const gate = new Promise<Response>(() => {});
    const slow = (handler: Handler): Handler => (url, init) => (held ? gate : handler(url, init));
    serve(fetchWithAuth, { ...routes, [ACTIVE]: slow(pages(() => [scan(40, 'running')])), [ENDED]: slow(ended) });
    render(<SecurityScansPage />);
    await inHistory('pc-1');
    held = true;
    await go(to);
    expect(screen.queryAllByText('pc-1')).toEqual([]);
    expect(screen.queryByTestId('scan-history-total')).toBeNull();
    expect(await screen.findByTestId('security-scan-history-loading')).toBeInTheDocument();
    // The running scans were of the former question as well.
    expect(screen.queryAllByText('pc-40')).toEqual([]);
  });

  describe('opened while a scan is being started', () => {
    const start = async (from: string) => {
      window.location.hash = from;
      useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: 'devices', action: 'execute' }] } } as never);
      let accept = () => {};
      const gate = new Promise<void>((resolve) => { accept = resolve; });
      serve(fetchWithAuth, { ...routes, '/security/scan/': async () => { await gate; return answer({ id: 's7' }); } });
      render(<SecurityScansPage />);
      await inHistory('pc-1');
      fireEvent.click(await screen.findByText('pc-far'));
      fireEvent.click(screen.getByRole('button', { name: 'Start scan' }));
      return async () => {
        await act(async () => { accept(); await gate; });
        await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
      };
    };

    it.each([['another sweep', LINK], ['all scans', '#scans']])('stay when it started from %s', async (_name, from) => {
      const accepted = await start(from);
      await go(`#scans&scans.failedOf=${OTHER}`);
      await accepted();
      expect(window.location.hash).toBe(`#scans&scans.failedOf=${OTHER}`);
      expect(screen.getByTestId('scan-failed-of-sweep')).toBeInTheDocument();
    });

    it('leave the address of another tab alone', async () => {
      const accepted = await start(LINK);
      const threats = `#threats&scans.failedOf=${SWEEP}`;
      await go(threats);
      await accepted();
      expect(window.location.hash).toBe(threats);
    });
  });

  it('a link with anything but the id of a sweep shows all scans', async () => {
    window.location.hash = '#scans&scans.failedOf=x%27';
    serve(fetchWithAuth, routes);
    render(<SecurityScansPage />);
    await inHistory('pc-1');
    expect(screen.getByTestId('scan-history-total')).toHaveTextContent('60');
    expect(screen.queryByTestId('scan-failed-of-sweep')).toBeNull();
  });
});

describe('Scans while the page stays open', () => {
  const tick = (ms = 10_000) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

  it('reads the running scans every 10 seconds, and the history when one of them ended', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let active: unknown[] = [scan(1, 'queued')];
    let ended: unknown[] = [];
    serve(fetchWithAuth, { [ACTIVE]: pages(() => active), [ENDED]: pages(() => ended), '/devices/options': options });
    render(<SecurityScansPage />);
    expect(await screen.findByTestId('scan-active-status-s1')).toHaveTextContent('Queued');
    active = [scan(1, 'running')];
    await tick();
    expect(await screen.findByTestId('scan-active-status-s1')).toHaveTextContent('Running');
    expect(reads(fetchWithAuth, ACTIVE)).toBe(2);
    expect(reads(fetchWithAuth, ENDED)).toBe(1);

    active = [];
    ended = [scan(1)];
    await tick();
    expect(await within(await screen.findByTestId('scan-history-table')).findByRole('link', { name: 'pc-1' })).toBeInTheDocument();
    expect(screen.getByText('No active scans.')).toBeInTheDocument();
  });

  it('lets a read of the history finish, and reads it once more for the scans that ended meanwhile', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let active: unknown[] = [scan(1, 'running'), scan(2, 'running')];
    let ended: unknown[] = [];
    let open = () => {};
    const gate = new Promise<void>((resolve) => { open = resolve; });
    serve(fetchWithAuth, {
      [ACTIVE]: pages(() => active),
      [ENDED]: async (url, init) => { await gate; return pages(() => ended)(url, init); },
      '/devices/options': options,
    });
    render(<SecurityScansPage />);
    await screen.findByTestId('scan-active-status-s1');
    active = [scan(2, 'running')];
    await tick();
    active = [];
    await tick();
    expect(reads(fetchWithAuth, ENDED)).toBe(1);
    ended = [scan(1), scan(2)];
    await act(async () => { open(); await gate; });
    await inHistory('pc-2');
    await settleFake();
    expect(reads(fetchWithAuth, ENDED)).toBe(2);
  });

  it('finds a scan that began and ended between two reads within a minute', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let ended: unknown[] = [];
    serve(fetchWithAuth, { [ACTIVE]: pages(() => []), [ENDED]: pages(() => ended), '/devices/options': options });
    render(<SecurityScansPage />);
    await screen.findByText('No scan history yet.');
    ended = [scan(9)];
    await tick(60_000);
    expect(await inHistory('pc-9')).toBeInTheDocument();
  });

  it('reads no history while only the running scans are shown', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    window.location.hash = '#scans&state=active';
    let active: unknown[] = [scan(1, 'running')];
    serve(fetchWithAuth, { [ACTIVE]: pages(() => active), [ENDED]: pages(() => many(1)), '/devices/options': options });
    render(<SecurityScansPage />);
    await screen.findByTestId('scan-active-status-s1');
    const before = reads(fetchWithAuth, ENDED);
    active = [];
    await tick();
    await tick(60_000);
    expect(screen.getByText('No active scans.')).toBeInTheDocument();
    expect(reads(fetchWithAuth, ENDED)).toBe(before);

    fireEvent.change(screen.getByTestId('scan-filter-state'), { target: { value: 'all' } });
    expect(await inHistory('pc-1')).toBeInTheDocument();
  });

  it('leaves a failed read with its Retry, until the person asks again', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let broken = true;
    const list: Handler = (url, init) => (broken ? answer({ error: 'x' }, 500) : pages(() => many(1))(url, init));
    serve(fetchWithAuth, { [ACTIVE]: list, [ENDED]: list, '/devices/options': options });
    render(<SecurityScansPage />);
    await screen.findByTestId('security-scan-history-error');
    await screen.findByTestId('security-scan-active-error');
    const before = [reads(fetchWithAuth, ACTIVE), reads(fetchWithAuth, ENDED)];
    broken = false;
    await tick(60_000);
    expect([reads(fetchWithAuth, ACTIVE), reads(fetchWithAuth, ENDED)]).toEqual(before);

    fireEvent.click(within(screen.getByTestId('security-scan-history-error')).getByRole('button'));
    expect(await inHistory('pc-1')).toBeInTheDocument();
  });

  it('reads nothing while it is hidden, and at once when it is seen again', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    serve(fetchWithAuth, { [ACTIVE]: pages(() => []), [ENDED]: pages(() => many(1)), '/devices/options': options });
    render(<SecurityScansPage />);
    await screen.findByTestId('scan-history-table');
    visibility = 'hidden';
    await tick(120_000);
    expect(reads(fetchWithAuth, '/security/scans?')).toBe(2);
    visibility = 'visible';
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); window.dispatchEvent(new Event('focus')); });
    await settleFake();
    expect(reads(fetchWithAuth, ACTIVE)).toBe(2);
    expect(reads(fetchWithAuth, ENDED)).toBe(2);
  });

  it('keeps the rows, and says so, when a later read fails; a later page is not read again', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    window.location.hash = `#scans&page=2&asOf=${encodeURIComponent(AS_OF)}`;
    const routes: Record<string, Handler> = { [ACTIVE]: pages(() => [scan(99, 'running')]), [ENDED]: pages(() => many(60)), '/devices/options': options };
    serve(fetchWithAuth, routes);
    render(<SecurityScansPage />);
    await screen.findByTestId('scan-active-status-s99');
    await inHistory('pc-26');
    const before = reads(fetchWithAuth, ENDED);
    routes[ACTIVE] = FAULTS[0]![1];
    await tick();
    expect(await screen.findByTestId('security-scan-active-stale')).toBeInTheDocument();
    expect(screen.getByTestId('scan-active-status-s99')).toBeInTheDocument();
    await tick(120_000);
    expect(reads(fetchWithAuth, ENDED)).toBe(before);
  });

  const settleFake = () => act(async () => { await vi.advanceTimersByTimeAsync(50); });
});
