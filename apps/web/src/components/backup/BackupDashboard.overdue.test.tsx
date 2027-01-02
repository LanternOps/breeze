import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import BackupDashboard from './BackupDashboard';
import { __resetOverdueRunsForTests } from './overdueRunStore';
import { runLogoutHooks } from '../../stores/logoutHooks';
import { showToast } from '../shared/Toast';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';

// The tab strip shows as many tabs as fit; jsdom has no widths of its own.
Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, value: 4000 });


const scope = { ready: true, status: 'resolved', scope: 'org', orgId: 'org-1', org: null, error: null };
vi.mock('@/hooks/useOrgScope', () => ({ useOrgScope: () => scope, getOrgScope: () => scope }));
vi.mock('./BackupHealthOverview', () => ({ default: () => null }));
vi.mock('./SnapshotBrowser', () => ({ default: () => <input aria-label="snapshot search" /> }));
vi.mock('../../stores/auth', async () => {
  const { create } = await import('zustand');
  return { registerOrgIdProvider: vi.fn(), fetchWithAuth: vi.fn(), fetchAndApplyPreferences: () => new Promise(() => {}), useAuthStore: create(() => ({ user: { id: 'u1', permissions: [{ resource: '*', action: '*' }] } })) };
});

vi.mock('../shared/Toast', async (original) => ({ ...await original<object>(), showToast: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const device = (n: number, state: Partial<Record<'online' | 'running' | 'canStart', boolean>> = {}) => ({
  id: `d${String(n).padStart(3, '0')}`, name: `PC-${n}`, lastBackup: null, online: true, running: false, canStart: true, ...state,
});
const offline = (n: number) => device(n, { online: false, canStart: false });
const running = (n: number) => device(n, { running: true, canStart: false });
const devices = (n: number) => Array.from({ length: n }, (_, i) => device(i + 1));

type Answer = Response | Promise<Response>;
let overdue: ReturnType<typeof devices>;
let page: (offset: number, limit: number) => Answer;
let run: (id: string) => Answer;
const servePage = (offset: number, limit: number) =>
  json({
    data: overdue.slice(offset, offset + limit),
    pagination: { limit, offset, total: overdue.length },
    counts: {
      ready: overdue.filter((d) => d.canStart).length,
      offline: overdue.filter((d) => !d.online).length,
      running: overdue.filter((d) => d.running).length,
      blocked: overdue.filter((d) => d.online && !d.running && !d.canStart).length,
    },
  });
const calls = (part: string) => fetchMock.mock.calls.filter(([url]) => String(url).includes(part));
/** The starts that left, as the real `fetchWithAuth` lets them: after the token, and only when `beforeSend` agrees. */
let sent: string[];
let token: () => Promise<void> | void;
const runs = () => [...sent];

const pressRun = async () => fireEvent.click(await screen.findByTestId('backup-run-overdue'));
const dialog = () => screen.findByTestId('backup-run-overdue-dialog');
const confirm = () => fireEvent.click(screen.getByTestId('backup-run-overdue-confirm'));
/** Lets the paced run go on. */
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const progress = () => screen.getByTestId('backup-run-overdue-progress');
const answers = (body: unknown, status: number, headers?: Record<string, string>) => new Response(JSON.stringify(body), { status, headers });
const result = () => screen.findByTestId('backup-run-overdue-result');

/** Every text that was on screen, also for one moment. */
const textsShown = () => {
  let texts = '';
  const observer = new MutationObserver((changes) => {
    for (const change of changes) for (const node of change.addedNodes) texts += `${node.textContent}\n`;
  });
  observer.observe(document.body, { childList: true, subtree: true });
  return () => { observer.disconnect(); return texts; };
};

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  __resetOverdueRunsForTests();
  scope.orgId = 'org-1';
  vi.clearAllMocks();
  window.location.hash = '';
  overdue = devices(164);
  page = servePage;
  run = () => json({ jobCount: 1 }, 201);
  sent = [];
  token = () => {};
  useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: '*', action: '*' }] } as never });
  fetchMock.mockImplementation(async (input, init) => {
    const url = new URL(String(input), 'http://x');
    if (url.pathname === '/backup/dashboard') {
      return json({ data: { attentionItems: [], overdueDevices: overdue.slice(0, 20), overdueTotal: overdue.length } });
    }
    if (url.pathname === '/backup/overdue-devices') {
      return page(Number(url.searchParams.get('offset')), Number(url.searchParams.get('limit')));
    }
    if (url.pathname.startsWith('/backup/jobs/run/')) {
      const id = url.pathname.split('/').pop()!;
      await token();
      init?.beforeSend?.();
      sent.push(id);
      return run(id);
    }
    return json({ data: { points: [] } });
  });
});

afterEach(() => { vi.useRealTimers(); });

describe('Run overdue', () => {
  it('reads the whole set, asks with its number, and starts each device once', async () => {
    render(<BackupDashboard />);
    await pressRun();
    expect(await dialog()).toHaveTextContent('Start a backup on 164 overdue devices that are online?');
    expect(calls('/backup/overdue-devices')).toEqual([['/backup/overdue-devices?limit=500&offset=0', { orgIdOverride: 'org-1' }]]);
    expect(runs()).toEqual([]);
    confirm();
    await wait(34_000);
    expect(await result()).toHaveTextContent('Overdue devices: 164 started, 0 refused, 0 not known.');
    expect(runs().sort()).toEqual(overdue.map((d) => d.id));
    // The request of each device is the one it always was, held to the organization it was asked for.
    const [url, init] = calls('/backup/jobs/run/')[0]!;
    expect([url, init?.method, init?.orgIdOverride, init?.body]).toEqual(['/backup/jobs/run/d001', 'POST', 'org-1', undefined]);
  });

  it('starts nothing when the question is dismissed, and can be pressed again', async () => {
    render(<BackupDashboard />);
    await pressRun();
    await dialog();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByTestId('backup-run-overdue-dialog')).toBeNull());
    expect(runs()).toEqual([]);
    await pressRun();
    await dialog();
  });

  it('starts nothing twice for two presses, neither of the button nor of the answer', async () => {
    overdue = devices(2);
    render(<BackupDashboard />);
    const button = await screen.findByTestId('backup-run-overdue');
    act(() => { button.click(); button.click(); });
    await dialog();
    expect(calls('/backup/overdue-devices')).toHaveLength(1);
    const answer = screen.getByTestId('backup-run-overdue-confirm');
    act(() => { answer.click(); answer.click(); });
    await result();
    expect(runs().sort()).toEqual(['d001', 'd002']);
  });

  it('sends only a few requests at a time', async () => {
    overdue = devices(12);
    let open = 0;
    let most = 0;
    run = async () => {
      most = Math.max(most, ++open);
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      open -= 1;
      return json({}, 201);
    };
    render(<BackupDashboard />);
    await pressRun();
    await dialog();
    confirm();
    await wait(12_000);
    await result();
    expect(runs()).toHaveLength(12);
    expect(most).toBeGreaterThan(1);
    expect(most).toBeLessThanOrEqual(4);
  });

  it('tells started, refused and not known apart', async () => {
    overdue = devices(6);
    run = (id) => {
      if (id === 'd002') return json({ code: 'offline', error: 'x' }, 409);
      if (id === 'd003') return Promise.reject(new Error('Failed to fetch'));
      if (id === 'd004') return new Response('<html>Bad gateway</html>', { status: 502 });
      if (id === 'd005') return json({ code: 'seed_not_due', jobIds: ['j1', 'j2'] }, 409);
      if (id === 'd006') return json({ error: 'Dispatch failed' }, 502);
      return json({ jobCount: 3 }, 201);
    };
    render(<BackupDashboard />);
    await pressRun();
    await dialog();
    confirm();
    await wait(2_000);
    const box = await result();
    expect(box).toHaveTextContent('5 backup jobs started.');
    expect(box).toHaveTextContent('Overdue devices: 2 started, 2 refused, 2 not known.');
    expect(box).toHaveTextContent('Device offline (1) – PC-2');
    expect(box).toHaveTextContent('Dispatch failed (1) – PC-6');
    const unknown = within(box).getByTestId('backup-run-unknown');
    expect(unknown).toHaveTextContent('PC-3, PC-4');
    expect(unknown).toHaveTextContent('may have started');
    expect(box).toHaveAttribute('data-tone', 'warning');
  });

  it('says that nothing was started when the set cannot be read, and tries again', async () => {
    page = () => json({ error: 'x' }, 500);
    render(<BackupDashboard />);
    await pressRun();
    const failed = await screen.findByTestId('backup-run-overdue-unread');
    expect(failed).toHaveTextContent('No backup was started');
    expect(screen.queryByTestId('backup-run-overdue-dialog')).toBeNull();
    expect(runs()).toEqual([]);
    page = servePage;
    fireEvent.click(screen.getByTestId('backup-run-overdue-unread-retry'));
    expect(await dialog()).toHaveTextContent('164 overdue devices');
    expect(screen.queryByTestId('backup-run-overdue-unread')).toBeNull();
  });

  it('starts at most 500, says so in the question, and says how many are left', async () => {
    overdue = devices(1240);
    render(<BackupDashboard />);
    await pressRun();
    expect(await dialog()).toHaveTextContent('Start a backup on 500 of the 1,240 overdue devices that are online?');
    confirm();
    await wait(101_000);
    const box = await result();
    expect(new Set(runs()).size).toBe(500);
    expect(box).toHaveTextContent('Overdue devices: 500 started');
    expect(box).toHaveTextContent('740 more overdue devices were not part of this run.');
    expect(box).toHaveAttribute('data-tone', 'warning');
  });

  it('starts no more than 5 in a second, however fast the server is', async () => {
    overdue = devices(40);
    const at: number[] = [];
    run = () => { at.push(Date.now()); return json({}, 201); };
    render(<BackupDashboard />);
    await pressRun();
    await dialog();
    confirm();
    await wait(9_000);
    await result();
    expect(at).toHaveLength(40);
    for (const from of at) expect(at.filter((t) => t >= from && t < from + 1_000).length).toBeLessThanOrEqual(5);
  });

  it('shows how far it is, and Stop sends nothing further and says what was not sent', async () => {
    overdue = devices(60);
    run = (id) => (id === 'd002' ? json({ code: 'offline' }, 409) : id === 'd003' ? Promise.reject(new Error('gone')) : json({}, 201));
    render(<BackupDashboard />);
    await pressRun();
    await dialog();
    confirm();
    await wait(1_900);
    // The test clock also runs with the real one, so a slow computer may be a few starts further.
    expect(progress()).toHaveTextContent(/[1-5]\d of 60/);
    expect(screen.getByTestId('backup-run-overdue')).toBeDisabled();
    fireEvent.click(screen.getByTestId('backup-run-overdue-stop'));
    const box = await result();
    const left = runs().length;
    expect(left).toBeLessThan(60);
    expect(box).toHaveTextContent(`The run was stopped. Overdue devices: ${left - 2} started, 1 refused, 1 not known, ${60 - left} not sent.`);
    expect(box).toHaveAttribute('data-tone', 'warning');
    await wait(5_000);
    expect(runs()).toHaveLength(left);
    expect(screen.queryByTestId('backup-run-overdue-progress')).toBeNull();
    expect(screen.getByTestId('backup-run-overdue')).toBeEnabled();
  });

  it('goes on when the page is left; back on the page the progress is there and the button is not free', async () => {
    overdue = devices(30);
    const first = render(<BackupDashboard />);
    await pressRun();
    await dialog();
    confirm();
    await wait(1_000);
    first.unmount();
    await wait(2_000);
    const second = render(<BackupDashboard />);
    const button = await screen.findByTestId('backup-run-overdue');
    expect(progress()).toHaveTextContent(/1\d of 30/);
    expect(button).toBeDisabled();
    fireEvent.click(button);
    second.unmount();
    // Another organization has its own button.
    scope.orgId = 'org-2';
    const other = render(<BackupDashboard />);
    expect(await screen.findByTestId('backup-run-overdue')).toBeEnabled();
    expect(screen.queryByTestId('backup-run-overdue-progress')).toBeNull();
    other.unmount();
    scope.orgId = 'org-1';
    await wait(6_000);
    expect(showToast).toHaveBeenCalledTimes(1);
    render(<BackupDashboard />);
    expect(await result()).toHaveTextContent('Overdue devices: 30 started');
    expect(runs().sort()).toEqual(overdue.map((d) => d.id));
    expect(calls('/backup/jobs/run/').every(([, init]) => init?.orgIdOverride === 'org-1')).toBe(true);
  });

  it('closes the question when the organization changes, and does not open it for the other one', async () => {
    const { rerender } = render(<BackupDashboard />);
    await pressRun();
    await dialog();
    scope.orgId = 'org-2';
    rerender(<BackupDashboard />);
    await waitFor(() => expect(screen.queryByTestId('backup-run-overdue-dialog')).toBeNull());
    scope.orgId = 'org-1';
    rerender(<BackupDashboard />);
    await wait(100);
    expect(screen.queryByTestId('backup-run-overdue-dialog')).toBeNull();
    expect(screen.getByTestId('backup-run-overdue')).toBeEnabled();
    expect(runs()).toEqual([]);
  });

  it('opens no question for a list that arrives after the organization changed', async () => {
    let late!: (response: Response) => void;
    page = () => new Promise<Response>((resolve) => { late = resolve; });
    const { rerender } = render(<BackupDashboard />);
    await pressRun();
    scope.orgId = 'org-2';
    rerender(<BackupDashboard />);
    await act(async () => { late(servePage(0, 500)); });
    scope.orgId = 'org-1';
    rerender(<BackupDashboard />);
    await wait(100);
    expect(screen.queryByTestId('backup-run-overdue-dialog')).toBeNull();
  });

  it('reads the list again before the first start when the question was open for more than a minute, and asks again about another number', async () => {
    overdue = devices(3);
    render(<BackupDashboard />);
    await pressRun();
    await dialog();
    await wait(61_000);
    overdue = devices(5);
    confirm();
    await waitFor(() => expect(calls('/backup/overdue-devices')).toHaveLength(2));
    const again = await dialog();
    expect(again).toHaveTextContent('Start a backup on 5 overdue devices that are online?');
    expect(again).toHaveTextContent('The number of devices that can start changed');
    expect(runs()).toEqual([]);
    confirm();
    await wait(2_000);
    expect(await result()).toHaveTextContent('5 started');
    expect(calls('/backup/overdue-devices')).toHaveLength(2);
  });

  it('starts the devices of the newer list when their number is the same', async () => {
    overdue = devices(2);
    render(<BackupDashboard />);
    await pressRun();
    await dialog();
    await wait(61_000);
    overdue = [device(1), device(9)];
    confirm();
    await wait(1_000);
    await result();
    expect(runs().sort()).toEqual(['d001', 'd009']);
  });

  it.each([
    ['a 401', () => json({ error: 'x' }, 401), 'your session could not be confirmed'],
    ['a session that is over', () => Promise.reject(Object.assign(new Error('x'), { name: 'AuthSessionExpiredError' })), 'your session could not be confirmed'],
    ['a session that cannot be renewed just now', () => Promise.reject(Object.assign(new Error('x'), { name: 'AuthRefreshUnavailableError' })), 'Try again shortly'],
    ['"MFA required"', () => json({ error: 'MFA required', code: 'MFA_REQUIRED' }, 403), 'multi-factor authentication'],
  ])('ends at %s, and says once why and how many were started before it', async (_what, answer, why) => {
    overdue = devices(20);
    run = (id) => (id > 'd003' ? answer() : json({}, 201));
    render(<BackupDashboard />);
    await pressRun();
    await dialog();
    confirm();
    await wait(6_000);
    const box = await result();
    expect(runs()).toHaveLength(4);
    expect(box.textContent!.split(why)).toHaveLength(2);
    expect(box).toHaveTextContent('Overdue devices: 3 started, 0 refused, 0 not known, 17 not sent.');
  });

  it('ends with the sign-out: nothing goes out for the next person, who sees nothing of it', async () => {
    overdue = devices(20);
    render(<BackupDashboard />);
    await pressRun();
    await dialog();
    confirm();
    await wait(1_000);
    const sent = runs().length;
    act(() => runLogoutHooks());
    await wait(6_000);
    expect(runs()).toHaveLength(sent);
    expect(screen.queryByTestId('backup-run-overdue-progress')).toBeNull();
    expect(screen.queryByTestId('backup-run-overdue-result')).toBeNull();
    expect(showToast).not.toHaveBeenCalled();
  });

  it('can be stopped while it waits after "too many requests"', async () => {
    overdue = devices(5);
    run = () => json({ error: 'Too many requests' }, 429);
    render(<BackupDashboard />);
    await pressRun();
    await dialog();
    confirm();
    await wait(3_000);
    fireEvent.click(screen.getByTestId('backup-run-overdue-stop'));
    expect(await result()).toHaveTextContent('0 started, 0 refused, 0 not known, 5 not sent.');
  });

  it('keeps the runs of two organizations together to 5 in a second', async () => {
    overdue = devices(20);
    const at: number[] = [];
    run = () => { at.push(Date.now()); return json({}, 201); };
    for (const org of ['org-1', 'org-2']) {
      scope.orgId = org;
      const { unmount } = render(<BackupDashboard />);
      await pressRun();
      await dialog();
      confirm();
      unmount();
    }
    await wait(10_000);
    expect(at).toHaveLength(40);
    for (const from of at) expect(at.filter((t) => t >= from && t < from + 1_000).length).toBeLessThanOrEqual(5);
    const orgs = calls('/backup/jobs/run/').map(([, init]) => init?.orgIdOverride);
    expect(orgs.filter((org) => org === 'org-2')).toHaveLength(20);
  });

  it.each([[2, 2], [3, 0]])('after a late yes and a page that is left: %i devices by then, %i started, and a message', async (now, started) => {
    overdue = devices(2);
    const { unmount } = render(<BackupDashboard />);
    await pressRun();
    await dialog();
    await wait(61_000);
    let late!: () => void;
    const held = new Promise<void>((resolve) => { late = resolve; });
    page = async (offset, limit) => { await held; return servePage(offset, limit); };
    overdue = devices(now);
    confirm();
    unmount();
    await act(async () => { late(); });
    await wait(1_000);
    expect(runs()).toHaveLength(started);
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
      message: expect.stringContaining(started ? '2 started' : 'No backup has been started yet'),
    }));
  });

  it('does not take the failure of a read that was left for the one of a new press', async () => {
    let fail!: () => void;
    page = () => new Promise<Response>((resolve) => { fail = () => resolve(json({}, 500)); });
    const first = render(<BackupDashboard />);
    await pressRun();
    first.unmount();
    render(<BackupDashboard />);
    let answer!: () => void;
    const held = new Promise<void>((resolve) => { answer = resolve; });
    page = async (offset, limit) => { await held; return servePage(offset, limit); };
    await pressRun();
    await act(async () => { fail(); });
    expect(screen.queryByTestId('backup-run-overdue-unread')).toBeNull();
    await act(async () => { answer(); });
    expect(await dialog()).toHaveTextContent('164 overdue devices');
  });

  it('is not green when a device gave no answer', async () => {
    overdue = devices(2);
    run = (id) => (id === 'd002' ? Promise.reject(new Error('gone')) : json({}, 201));
    render(<BackupDashboard />);
    await pressRun();
    await dialog();
    confirm();
    expect(await result()).toHaveAttribute('data-tone', 'warning');
  });

  it('keeps the overview on screen while it is read again', async () => {
    overdue = devices(1);
    render(<BackupDashboard />);
    await pressRun();
    await dialog();
    const normal = fetchMock.getMockImplementation()!;
    let answer!: () => void;
    const held = new Promise<void>((resolve) => { answer = resolve; });
    fetchMock.mockImplementation(async (input, init) => {
      if (String(input) === '/backup/dashboard') await held;
      return normal(input, init);
    });
    confirm();
    await result();
    await waitFor(() => expect(calls('/backup/dashboard')).toHaveLength(2));
    expect(screen.getByText('PC-1')).toBeInTheDocument();
    expect(screen.queryByText(/Loading backup overview/)).toBeNull();
    await act(async () => { answer(); });
  });

  it('reads the overview again after the run, behind the tab that is open', async () => {
    overdue = devices(1);
    render(<BackupDashboard />);
    await pressRun();
    await dialog();
    let answer!: (response: Response) => void;
    run = () => new Promise<Response>((resolve) => { answer = resolve; });
    confirm();
    fireEvent.click(screen.getByRole('tab', { name: /Snapshots/ }));
    fireEvent.change(await screen.findByLabelText('snapshot search'), { target: { value: 'half a word' } });
    const before = calls('/backup/dashboard').length;
    overdue = [];
    const normal = fetchMock.getMockImplementation()!;
    let read!: () => void;
    const held = new Promise<void>((resolve) => { read = resolve; });
    fetchMock.mockImplementation(async (input, init) => {
      if (String(input) === '/backup/dashboard') await held;
      return normal(input, init);
    });
    await act(async () => { answer(json({}, 201)); });
    await waitFor(() => expect(calls('/backup/dashboard')).toHaveLength(before + 1));
    expect(screen.getByLabelText('snapshot search')).toHaveValue('half a word');
    await act(async () => { read(); });
    expect(screen.getByLabelText('snapshot search')).toHaveValue('half a word');
    fireEvent.click(screen.getByRole('tab', { name: /Overview/ }));
    expect(await screen.findByText('All devices are on schedule. Nothing overdue.')).toBeInTheDocument();
  });

  it.each([
    ['as long as the answer says', { 'Retry-After': '7' }, 7_000],
    ['a whole window of the limit when it does not say', undefined, 60_000],
  ])('waits %s after "too many requests", with every start, and then starts the device', async (_what, headers, rest) => {
    overdue = devices(4);
    let limited = true;
    run = (id) => {
      if (id !== 'd002' || !limited) return json({ jobCount: 1 }, 201);
      limited = false;
      return answers({ error: 'Too many requests' }, 429, headers);
    };
    render(<BackupDashboard />);
    await pressRun();
    await dialog();
    confirm();
    await wait(rest - 500);
    const sent = runs().length;
    expect(sent).toBeLessThanOrEqual(2);
    expect(progress()).toBeInTheDocument();
    await wait(2_000);
    expect(await result()).toHaveTextContent('Overdue devices: 4 started, 0 refused, 0 not known.');
    expect(runs().filter((id) => id === 'd002')).toHaveLength(2);
  });

  it('still says how it ended when the page is gone by then', async () => {
    overdue = devices(1);
    let answer!: (response: Response) => void;
    run = () => new Promise<Response>((resolve) => { answer = resolve; });
    const { unmount } = render(<BackupDashboard />);
    await pressRun();
    await dialog();
    confirm();
    await waitFor(() => expect(runs()).toHaveLength(1));
    unmount();
    await act(async () => { answer(json({ jobCount: 1 }, 201)); });
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Overdue devices: 1 started, 0 refused, 0 not known.' }),
    ));
  });

  it('asks nothing when no device is overdue any more', async () => {
    render(<BackupDashboard />);
    await screen.findByTestId('backup-run-overdue');
    overdue = [];
    await pressRun();
    expect(await result()).toHaveTextContent('No device is overdue any more.');
    expect(screen.queryByTestId('backup-run-overdue-dialog')).toBeNull();
  });

  it('leaves an ended session to the login redirect', async () => {
    page = () => json({}, 401);
    render(<BackupDashboard />);
    await pressRun();
    await waitFor(() => expect(screen.getByTestId('backup-run-overdue')).toBeEnabled());
    expect(screen.queryByTestId('backup-run-overdue-unread')).toBeNull();
    expect(screen.queryByTestId('backup-run-overdue-dialog')).toBeNull();
  });

  describe('starts only what can start now', () => {
    it('asks with the number that can, says how many cannot, and starts none of those', async () => {
      overdue = [...devices(3), offline(4), offline(5), running(6), device(7, { canStart: false })];
      render(<BackupDashboard />);
      await pressRun();
      const box = await dialog();
      expect(box).toHaveTextContent('Start a backup on 3 overdue devices that are online?');
      expect(box).toHaveTextContent('Not part of this run: 2 offline, 1 already running a backup.');
      expect(box).toHaveTextContent('1 overdue device has no usable backup configuration.');
      confirm();
      await wait(2_000);
      expect(await result()).toHaveTextContent('Overdue devices: 3 started, 0 refused, 0 not known. 4 more overdue devices were not part of this run.');
      expect(await result()).toHaveAttribute('data-tone', 'warning');
      expect(runs()).toEqual(['d001', 'd002', 'd003']);
    });

    it('takes 500 of those that can', async () => {
      overdue = [...devices(740), offline(741)];
      render(<BackupDashboard />);
      await pressRun();
      expect(await dialog()).toHaveTextContent('Start a backup on 500 of the 740 overdue devices that are online?');
      expect(await dialog()).toHaveTextContent('1 offline, 0 already running');
    });

    it('asks nothing when none can', async () => {
      overdue = [offline(1), running(2)];
      render(<BackupDashboard />);
      await pressRun();
      expect(await result()).toHaveTextContent('No overdue device can start a backup now');
      expect(await result()).toHaveAttribute('data-tone', 'warning');
      expect(screen.queryByTestId('backup-run-overdue-dialog')).toBeNull();
    });

    it('says in the list which device is offline and which has a backup under way', async () => {
      overdue = [device(1), offline(2), running(3)];
      render(<BackupDashboard />);
      const row = async (name: string) => (await screen.findByText(name)).closest('div')!;
      expect(await row('PC-1')).not.toHaveTextContent(/offline|already running/i);
      expect(await row('PC-2')).toHaveTextContent('Device offline');
      expect(await row('PC-3')).toHaveTextContent('A backup is already running');
    });
  });

  const start = async (n: number) => {
    overdue = devices(n);
    const page = render(<BackupDashboard />);
    await pressRun();
    await dialog();
    confirm();
    return page;
  };
  const never = () => new Promise<never>(() => {});

  describe('ends', () => {
    it('ten minutes after the yes, also when no timer ran in between', async () => {
      await start(40);
      await wait(1_000);
      const before = runs().length;
      vi.setSystemTime(Date.now() + 10 * 60_000);
      await wait(2_000);
      expect(runs()).toHaveLength(before);
      expect(await result()).toHaveTextContent('The run ended after ten minutes.');
      expect(await result()).toHaveTextContent(`${before} started, 0 refused, 0 not known, ${40 - before} not sent.`);
    });

    it.each([
      ['no answer', () => Promise.reject(new Error('Failed to fetch'))],
      ['502', () => json({ error: 'Dispatch failed' }, 502)],
      ['503', () => json({ error: 'Service unavailable' }, 503)],
      ['504', () => new Response('', { status: 504 })],
    ])('after five times %s in a row', async (_what, answer) => {
      run = answer;
      await start(30);
      await wait(10_000);
      const box = await result();
      expect(runs()).toHaveLength(5);
      expect(box).toHaveTextContent('The run ended because the server did not answer several times in a row.');
      expect(box).toHaveTextContent('25 not sent.');
    });

    it('not while other answers come in between', async () => {
      run = (id) => (Number(id.slice(1)) % 5 === 0 ? json({}, 201) : json({}, 503));
      await start(20);
      await wait(10_000);
      expect(runs()).toHaveLength(20);
      expect(await result()).toHaveTextContent('4 started, 0 refused, 16 not known.');
    });

    it('takes a 503 for a refusal only when it names one', async () => {
      run = (id) => json(id === 'd001' ? { code: 'offline', error: 'x' } : { code: 'MAINTENANCE', error: 'x' }, 503);
      await start(2);
      await wait(1_000);
      expect(await result()).toHaveTextContent('0 started, 1 refused, 1 not known.');
    });

    it.each([
      ['no answer comes', () => never()],
      ['the body of the answer never ends', () => ({ ok: true, status: 201, headers: new Headers(), json: never }) as unknown as Response],
    ])('a start after 30 s when %s', async (_what, answer) => {
      run = answer;
      await start(1);
      await wait(29_000);
      expect(progress()).toBeInTheDocument();
      await wait(2_000);
      expect(await result()).toHaveTextContent('0 started, 0 refused, 1 not known.');
    });

    it('a start that waits for its session longer than that as not sent, and never sends it', async () => {
      let go!: () => void;
      token = () => new Promise<void>((resolve) => { go = resolve; });
      await start(1);
      await wait(31_000);
      expect(await result()).toHaveTextContent('1 not sent.');
      expect(await result()).toHaveTextContent('Try again shortly');
      await act(async () => { go(); });
      expect(runs()).toEqual([]);
    });
  });

  describe('belongs to the person who pressed', () => {
    it.each([['another person', { id: 'u2' }], ['nobody', null]])('and ends without a word when %s is signed in', async (_what, user) => {
      await start(20);
      await wait(1_000);
      const before = runs().length;
      const reads = calls('/backup/dashboard').length;
      act(() => useAuthStore.setState({ user: user as never }));
      expect(screen.queryByTestId('backup-run-overdue-progress')).toBeNull();
      await wait(6_000);
      expect(runs()).toHaveLength(before);
      expect(screen.queryByTestId('backup-run-overdue-result')).toBeNull();
      expect(calls('/backup/dashboard')).toHaveLength(reads);
      expect(showToast).not.toHaveBeenCalled();
    });

    it('and the next person does not wait for the limit of the one before', async () => {
      let late!: (response: Response) => void;
      run = (id) => (id === 'd001' ? json({}, 429) : new Promise<Response>((resolve) => { late = resolve; }));
      await start(3);
      await wait(100);
      act(() => useAuthStore.setState({ user: { id: 'u2', permissions: [{ resource: '*', action: '*' }] } as never }));
      run = () => json({}, 201);
      await pressRun();
      await dialog();
      confirm();
      await wait(2_000);
      expect(await result()).toHaveTextContent('3 started');
      expect(late).toBeUndefined();
    });

    it('and an answer for the one before makes nobody wait', async () => {
      let late!: (response: Response) => void;
      run = () => new Promise<Response>((resolve) => { late = resolve; });
      await start(1);
      await wait(100);
      act(() => useAuthStore.setState({ user: { id: 'u2', permissions: [{ resource: '*', action: '*' }] } as never }));
      await act(async () => { late(json({}, 429)); });
      run = () => json({}, 201);
      await pressRun();
      await dialog();
      confirm();
      await wait(2_000);
      expect(await result()).toHaveTextContent('1 started');
    });
  });

  it('causes no read of the overview when the sign-out clears it', async () => {
    await start(1);
    await result();
    await waitFor(() => expect(calls('/backup/dashboard')).toHaveLength(2));
    act(() => runLogoutHooks());
    await wait(1_000);
    expect(calls('/backup/dashboard')).toHaveLength(2);
  });

  it('sends nothing after Stop, also not what waited for a token', async () => {
    let go!: () => void;
    const held = new Promise<void>((resolve) => { go = resolve; });
    token = () => held;
    await start(6);
    await wait(1_000);
    expect(calls('/backup/jobs/run/').length).toBeGreaterThan(0);
    fireEvent.click(screen.getByTestId('backup-run-overdue-stop'));
    await act(async () => { go(); });
    expect(await result()).toHaveTextContent('0 started, 0 refused, 0 not known, 6 not sent.');
    expect(runs()).toEqual([]);
  });

  it('counts a device whose jobs were only queued in part as started, and names it', async () => {
    run = (id) => (id === 'd001' ? json({ error: 'Redis unavailable', jobIds: ['j1', 'j2'] }, 502) : json({ jobCount: 1 }, 201));
    await start(2);
    await wait(1_000);
    const box = await result();
    expect(box).toHaveTextContent('3 backup jobs started.');
    expect(box).toHaveTextContent('2 started, 0 refused, 0 not known.');
    expect(within(box).getByTestId('backup-run-partly')).toHaveTextContent('1 device started only in part: PC-1');
    expect(box).toHaveAttribute('data-tone', 'warning');
  });

  describe('the end is seen', () => {
    const toast = () => vi.mocked(showToast).mock.calls.map(([t]) => t);

    it('on another tab of the backup page, by a message', async () => {
      let answer!: () => void;
      const held = new Promise<void>((resolve) => { answer = resolve; });
      run = async () => { await held; return json({}, 201); };
      await start(1);
      fireEvent.click(screen.getByRole('tab', { name: /Snapshots/ }));
      await screen.findByLabelText('snapshot search');
      await act(async () => { answer(); });
      await waitFor(() => expect(toast()).toEqual([{ type: 'success', message: 'Overdue devices: 1 started, 0 refused, 0 not known.' }]));
      fireEvent.click(screen.getByRole('tab', { name: /Overview/ }));
      expect(await result()).toHaveTextContent('1 started');
    });

    it.each([
      ['refused', 2, () => json({ code: 'already_running' }, 409), '1 started, 1 refused'],
      ['not known', 2, () => Promise.reject(new Error('gone')), '1 not known'],
      ['left over', 501, null, 'Overdue devices: 500 started, 0 refused, 0 not known. 1 more overdue device was not part of this run.'],
      ['started in part', 2, () => json({ error: 'x', jobIds: ['j'] }, 502), '1 device started only in part: PC-2'],
    ])('with a message that is not green when something was %s', async (_what, n, answer, text) => {
      run = (id) => (id === 'd002' && answer ? answer() : json({}, 201));
      (await start(n)).unmount();
      await wait(n * 200 + 1_000);
      expect(toast()).toEqual([{ type: 'warning', message: expect.stringContaining(text) }]);
    });

    it('with a message that says why the rest was not sent', async () => {
      run = () => json({}, 504);
      (await start(20)).unmount();
      await wait(5_000);
      expect(toast()).toEqual([{ type: 'warning', message: expect.stringMatching(/did not answer.*15 not sent/) }]);
    });

    it('on the page itself without a message', async () => {
      await start(1);
      await result();
      await wait(500);
      expect(showToast).not.toHaveBeenCalled();
    });

    it('on a second page that is still there when the first is left', async () => {
      let answer!: () => void;
      const held = new Promise<void>((resolve) => { answer = resolve; });
      run = async () => { await held; return json({}, 201); };
      const first = await start(1);
      const second = render(<BackupDashboard />);
      first.unmount();
      await act(async () => { answer(); });
      await within(second.container).findByTestId('backup-run-overdue-result');
      expect(showToast).not.toHaveBeenCalled();
    });

    it('until the page is left, or the button is pressed again', async () => {
      const first = await start(1);
      await result();
      await pressRun();
      await dialog();
      expect(screen.queryByTestId('backup-run-overdue-result')).toBeNull();
      confirm();
      await result();
      first.unmount();
      render(<BackupDashboard />);
      await screen.findByTestId('backup-run-overdue');
      expect(screen.queryByTestId('backup-run-overdue-result')).toBeNull();
    });
  });

  it('says that this browser tab must stay open while it runs', async () => {
    await start(20);
    await wait(500);
    expect(progress()).toHaveTextContent('Keep this browser tab open and in view until the run has ended.');
  });

  it('gives a device up after six times "too many requests"', async () => {
    run = () => answers({ error: 'Too many requests' }, 429, { 'Retry-After': '1' });
    await start(1);
    await wait(30_000);
    expect(runs()).toHaveLength(6);
    expect(await result()).toHaveTextContent('0 started, 1 refused');
  });

  it('waits no longer than a whole window, whatever the answer says', async () => {
    let limited = true;
    run = () => {
      if (!limited) return json({}, 201);
      limited = false;
      return answers({}, 429, { 'Retry-After': '3600' });
    };
    await start(1);
    await wait(61_000);
    expect(await result()).toHaveTextContent('1 started');
  });

  it('shows that it stops, also after the next answer, and was not stopped when every device was asked', async () => {
    const open: Array<() => void> = [];
    run = () => new Promise<Response>((resolve) => { open.push(() => resolve(json({}, 201))); });
    await start(3);
    await wait(1_000);
    expect(open).toHaveLength(3);
    const stop = () => screen.getByTestId('backup-run-overdue-stop');
    fireEvent.click(stop());
    expect(stop()).toHaveTextContent('Stopping…');
    expect(stop()).toBeDisabled();
    await act(async () => { open[0]!(); });
    expect(progress()).toHaveTextContent('1 of 3');
    expect(stop()).toHaveTextContent('Stopping…');
    await act(async () => { open[1]!(); open[2]!(); });
    expect(await result()).toHaveTextContent('Overdue devices: 3 started, 0 refused, 0 not known.');
    expect(await result()).not.toHaveTextContent('was stopped');
  });

  it('does not take the end of a run in one organization for one in another', async () => {
    const readsOfSwitch = async (ran: boolean) => {
      __resetOverdueRunsForTests();
      scope.orgId = 'org-1';
      overdue = devices(1);
      const { rerender, unmount } = render(<BackupDashboard />);
      if (ran) { await pressRun(); await dialog(); confirm(); await result(); }
      await wait(500);
      const before = calls('/backup/dashboard').length;
      scope.orgId = 'org-2';
      rerender(<BackupDashboard />);
      await wait(500);
      unmount();
      return calls('/backup/dashboard').length - before;
    };
    expect(await readsOfSwitch(true)).toBe(await readsOfSwitch(false));
  });

  it('starts nothing after a late yes when no device is overdue any more', async () => {
    overdue = devices(2);
    render(<BackupDashboard />);
    await pressRun();
    await dialog();
    await wait(61_000);
    overdue = [];
    confirm();
    expect(await result()).toHaveTextContent('No device is overdue any more.');
    expect(runs()).toEqual([]);
  });

  it('says that the list could not be read after a late yes, also when the page is gone', async () => {
    overdue = devices(2);
    const { unmount } = render(<BackupDashboard />);
    await pressRun();
    await dialog();
    await wait(61_000);
    page = () => json({}, 500);
    confirm();
    unmount();
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({
      type: 'error', message: 'Breeze could not read which devices are overdue. No backup was started.',
    }));
  });

  it('shows no error for a read that never left, because the session could not be renewed', async () => {
    page = () => Promise.reject(Object.assign(new Error('x'), { name: 'AuthThrottledError' }));
    render(<BackupDashboard />);
    await pressRun();
    await waitFor(() => expect(screen.getByTestId('backup-run-overdue')).toBeEnabled());
    expect(screen.queryByTestId('backup-run-overdue-unread')).toBeNull();
  });
});

describe('the overdue devices', () => {
  it('says how many of them the page shows, and shows all in pages', async () => {
    render(<BackupDashboard />);
    expect(await screen.findByTestId('backup-overdue-shown')).toHaveTextContent('Showing 20 of 164 overdue devices.');
    fireEvent.click(screen.getByTestId('backup-overdue-all'));
    const list = await screen.findByTestId('backup-overdue-dialog');
    expect(await within(list).findByText('PC-25')).toBeInTheDocument();
    expect(within(list).queryByText('PC-26')).toBeNull();
    expect(screen.getByTestId('backup-overdue-pages-range')).toHaveTextContent('164');
    fireEvent.click(screen.getByTestId('backup-overdue-pages-next'));
    expect(await within(list).findByText('PC-26')).toBeInTheDocument();
    expect(within(list).queryByText('PC-25')).toBeNull();
    expect(calls('/backup/overdue-devices').at(-1)).toEqual(['/backup/overdue-devices?limit=25&offset=25', { orgIdOverride: 'org-1' }]);
  });

  it('never shows an earlier page that answers late', async () => {
    let late!: (response: Response) => void;
    page = (offset, limit) => (offset === 25 ? new Promise<Response>((resolve) => { late = resolve; }) : servePage(offset, limit));
    render(<BackupDashboard />);
    fireEvent.click(await screen.findByTestId('backup-overdue-all'));
    const list = await screen.findByTestId('backup-overdue-dialog');
    await within(list).findByText('PC-1');
    fireEvent.click(screen.getByTestId('backup-overdue-pages-next'));
    fireEvent.click(screen.getByTestId('backup-overdue-pages-next'));
    await within(list).findByText('PC-51');
    await act(async () => { late(servePage(25, 25)); });
    expect(within(list).queryByText('PC-26')).toBeNull();
    expect(within(list).getByText('PC-51')).toBeInTheDocument();
  });

  it('steps back from a page that is gone, and never says that nothing is overdue on the way', async () => {
    overdue = devices(30);
    render(<BackupDashboard />);
    fireEvent.click(await screen.findByTestId('backup-overdue-all'));
    const list = await screen.findByTestId('backup-overdue-dialog');
    await within(list).findByText('PC-1');
    overdue = devices(20);
    let back!: () => void;
    const held = new Promise<void>((resolve) => { back = resolve; });
    page = async (offset, limit) => { if (offset === 0) await held; return servePage(offset, limit); };
    const shown = textsShown();
    fireEvent.click(screen.getByTestId('backup-overdue-pages-next'));
    await waitFor(() => expect(calls('/backup/overdue-devices').at(-1)![0]).toContain('offset=0'));
    await act(async () => { back(); });
    expect(await within(list).findByText('PC-20')).toBeInTheDocument();
    expect(shown()).not.toContain('Nothing overdue');
  });

  it('says so when a page cannot be read, and reads it again', async () => {
    page = () => json({}, 500);
    render(<BackupDashboard />);
    fireEvent.click(await screen.findByTestId('backup-overdue-all'));
    const retry = await screen.findByTestId('backup-overdue-failed-retry');
    page = servePage;
    fireEvent.click(retry);
    expect(await within(screen.getByTestId('backup-overdue-dialog')).findByText('PC-1')).toBeInTheDocument();
  });

  it('offers no list of all when the page shows them all', async () => {
    overdue = devices(3);
    render(<BackupDashboard />);
    await screen.findByText('PC-3');
    expect(screen.queryByTestId('backup-overdue-all')).toBeNull();
  });
});
