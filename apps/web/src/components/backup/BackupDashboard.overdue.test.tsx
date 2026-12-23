import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import BackupDashboard from './BackupDashboard';
import { showToast } from '../shared/Toast';
import { fetchWithAuth } from '../../stores/auth';

const scope = { ready: true, status: 'resolved', scope: 'org', orgId: 'org-1', org: null, error: null };
vi.mock('@/hooks/useOrgScope', () => ({ useOrgScope: () => scope, getOrgScope: () => scope }));
vi.mock('./BackupHealthOverview', () => ({ default: () => null }));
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
const result = () => screen.findByTestId('backup-run-overdue-result');

beforeEach(() => {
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

describe('Run overdue', () => {
  it('reads the whole set, asks with its number, and starts each device once', async () => {
    render(<BackupDashboard />);
    await pressRun();
    expect(await dialog()).toHaveTextContent('Start backups on 164 devices?');
    expect(calls('/backup/overdue-devices').map(([url]) => url)).toEqual([
      '/backup/overdue-devices?limit=100&offset=0', '/backup/overdue-devices?limit=100&offset=100',
    ]);
    expect(runs()).toEqual([]);
    confirm();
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
      await new Promise((resolve) => setTimeout(resolve, 5));
      open -= 1;
      return json({}, 201);
    };
    render(<BackupDashboard />);
    await pressRun();
    await dialog();
    confirm();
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
    page = (offset, limit) => (offset === 0 ? servePage(offset, limit) : json({ error: 'x' }, 500));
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

  it('says in the question that the set is not complete, and in the result what was left out', async () => {
    // The list grows with every read, so no walk sees one state.
    let extra = 0;
    page = (offset, limit) => json({
      data: overdue.slice(offset, offset + limit), pagination: { limit, offset, total: overdue.length + ++extra },
    });
    render(<BackupDashboard />);
    await pressRun();
    expect(await dialog()).toHaveTextContent('Breeze could not read the complete list (164 of 168)');
    expect(runs()).toEqual([]);
    confirm();
    const box = await result();
    expect(box).toHaveTextContent('4 more were not in the list and were not started.');
    expect(box).toHaveAttribute('data-tone', 'warning');
  });

  it('does not call the set complete when it changed under the read, also when the numbers agree', async () => {
    // One device stops being overdue between the pages of each walk: another slips past the reader.
    page = (offset, limit) => {
      const answer = servePage(offset, limit);
      if (offset === 0) overdue = overdue.slice(1);
      return answer;
    };
    render(<BackupDashboard />);
    await pressRun();
    expect(await dialog()).toHaveTextContent('The list of overdue devices changed while it was read');
    confirm();
    const box = await result();
    expect(box).toHaveTextContent('so a device can be missing from it');
    expect(box).toHaveAttribute('data-tone', 'warning');
  });

  it('waits when it is asked to slow down, and then starts the device', async () => {
    overdue = devices(2);
    let limited = true;
    run = (id) => {
      if (id !== 'd002' || !limited) return json({ jobCount: 1 }, 201);
      limited = false;
      return new Response(JSON.stringify({ error: 'Too many requests' }), { status: 429, headers: { 'Retry-After': '0' } });
    };
    render(<BackupDashboard />);
    await pressRun();
    await dialog();
    confirm();
    expect(await result()).toHaveTextContent('Overdue devices: 2 started, 0 refused, 0 not known.');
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
    expect(calls('/backup/overdue-devices').at(-1)![0]).toBe('/backup/overdue-devices?limit=25&offset=25');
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
