import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import BackupDashboard from './BackupDashboard';
import { __resetOverdueRunsForTests } from './overdueRunStore';
import { runLogoutHooks } from '../../stores/logoutHooks';
import { showToast } from '../shared/Toast';
import { fetchWithAuth } from '../../stores/auth';

const scope = { ready: true, status: 'resolved', scope: 'org', orgId: 'org-1', org: null, error: null };
vi.mock('@/hooks/useOrgScope', () => ({ useOrgScope: () => scope, getOrgScope: () => scope }));
vi.mock('./BackupHealthOverview', () => ({ default: () => null }));
vi.mock('./SnapshotBrowser', () => ({ default: () => <input aria-label="snapshot search" /> }));
vi.mock('../../stores/auth', () => ({ registerOrgIdProvider: vi.fn(), fetchWithAuth: vi.fn() }));

vi.mock('../shared/Toast', async (original) => ({ ...await original<object>(), showToast: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const device = (n: number) => ({ id: `d${String(n).padStart(3, '0')}`, name: `PC-${n}`, lastBackup: null });
const devices = (n: number) => Array.from({ length: n }, (_, i) => device(i + 1));

type Answer = Response | Promise<Response>;
let overdue: ReturnType<typeof devices>;
let page: (offset: number, limit: number) => Answer;
let run: (id: string) => Answer;
const servePage = (offset: number, limit: number) =>
  json({ data: overdue.slice(offset, offset + limit), pagination: { limit, offset, total: overdue.length } });
const calls = (part: string) => fetchMock.mock.calls.filter(([url]) => String(url).includes(part));
const runs = () => calls('/backup/jobs/run/').map(([url]) => String(url).split('/').pop());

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
  fetchMock.mockImplementation(async (input) => {
    const url = new URL(String(input), 'http://x');
    if (url.pathname === '/backup/dashboard') {
      return json({ data: { attentionItems: [], overdueDevices: overdue.slice(0, 20), overdueTotal: overdue.length } });
    }
    if (url.pathname === '/backup/overdue-devices') {
      return page(Number(url.searchParams.get('offset')), Number(url.searchParams.get('limit')));
    }
    if (url.pathname.startsWith('/backup/jobs/run/')) return run(url.pathname.split('/').pop()!);
    return json({ data: { points: [] } });
  });
});

afterEach(() => { vi.useRealTimers(); });

describe('Run overdue', () => {
  it('reads the whole set, asks with its number, and starts each device once', async () => {
    render(<BackupDashboard />);
    await pressRun();
    expect(await dialog()).toHaveTextContent('Start backups on 164 devices?');
    expect(calls('/backup/overdue-devices')).toEqual([['/backup/overdue-devices?limit=500&offset=0', { orgIdOverride: 'org-1' }]]);
    expect(runs()).toEqual([]);
    confirm();
    await wait(34_000);
    expect(await result()).toHaveTextContent('Overdue devices: 164 started, 0 refused, 0 not known.');
    expect(runs().sort()).toEqual(overdue.map((d) => d.id));
    // The request of each device is the one it always was, held to the organization it was asked for.
    expect(calls('/backup/jobs/run/')[0]).toEqual(['/backup/jobs/run/d001', { method: 'POST', orgIdOverride: 'org-1' }]);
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
    expect(await dialog()).toHaveTextContent('164 devices');
    expect(screen.queryByTestId('backup-run-overdue-unread')).toBeNull();
  });

  it('starts at most 500, says so in the question, and says how many are left', async () => {
    overdue = devices(1240);
    render(<BackupDashboard />);
    await pressRun();
    expect(await dialog()).toHaveTextContent('Start backups on 500 devices?');
    expect(await dialog()).toHaveTextContent('the first 500 of 1,240 overdue devices');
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
    expect(progress()).toHaveTextContent('10 of 60');
    expect(screen.getByTestId('backup-run-overdue')).toBeDisabled();
    fireEvent.click(screen.getByTestId('backup-run-overdue-stop'));
    const box = await result();
    expect(box).toHaveTextContent('The run was stopped. Overdue devices: 8 started, 1 refused, 1 not known, 50 not sent.');
    expect(box).toHaveAttribute('data-tone', 'warning');
    await wait(5_000);
    expect(runs()).toHaveLength(10);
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
    expect(again).toHaveTextContent('Start backups on 5 devices?');
    expect(again).toHaveTextContent('The number of overdue devices changed');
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
    expect(await dialog()).toHaveTextContent('164 devices');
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
    fireEvent.click(screen.getByRole('button', { name: /Snapshots/ }));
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
    fireEvent.click(screen.getByRole('button', { name: /Overview/ }));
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
