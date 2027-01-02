import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchMock = vi.hoisted(() => vi.fn());
const applyOrgSwitch = vi.hoisted(() => vi.fn());
const navigateTo = vi.hoisted(() => vi.fn());
const showToast = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: fetchMock,
}));
vi.mock('@/lib/orgSwitch', () => ({ applyOrgSwitch }));
vi.mock('@/lib/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/navigation')>()),
  navigateTo,
}));
vi.mock('../shared/Toast', () => ({ showToast }));
vi.mock('@/lib/scrollWithin', () => ({ scrollWithinNearest: vi.fn(() => true) }));
vi.mock('./BackupVerificationTab', () => ({ default: () => null }));
vi.mock('./DeviceVaultStatus', () => ({ default: () => null }));
vi.mock('./ExternalBackupCard', () => ({ default: () => null }));

import { RecordOrgProvider } from '@/hooks/useRecordOrg';
import { parseHashGrammar } from '@/lib/hashParams';
import { useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { parseListHash } from '../shared/list/useListHashState';
import { BACKUP_JOBS_HASH, matchesBackupJob } from './backupJobFilter';
import DeviceBackupTab from './DeviceBackupTab';
import { parseRestoreHash } from './restoreHash';

const OWN = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const DEVICE = 'SRV, 01 & co';

const respond = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const job = (n: number, over: object = {}) => ({
  id: `job-${n}`, deviceId: 'd1', deviceName: DEVICE, type: 'manual', status: 'completed',
  startedAt: '2026-03-30T00:00:00Z', completedAt: '2026-03-30T00:10:00Z', totalSize: 1, errorCount: 0, ...over,
});
const point = (id: string, over: object = {}) => ({
  id, deviceId: 'd1', deviceName: DEVICE, label: `Point ${id}`, backupType: 'file',
  createdAt: '2026-03-30T00:00:00Z', legalHold: false, isImmutable: false, ...over,
});
const live = (id = 'live') => ({
  id, status: 'running', backupMode: 'file', backupType: 'file', createdAt: '2026-03-31T00:00:00Z', startedAt: '2026-03-31T00:00:00Z',
  totalSize: 100, transferredSize: 25, fileCount: 1, totalFiles: 4, lastProgressAt: null, lastKeepaliveAt: null,
});

let jobs: object[];
let points: object[];
let active: object[];
let cancel: () => Promise<Response>;
const cancels = () => fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/cancel'));

const may = (...grants: string[]) => useAuthStore.setState({
  user: { id: 'u1', permissions: grants.map((grant) => { const [resource, action] = grant.split(':'); return { resource, action }; }) } as never,
});
const show = (orgId = OWN) => render(<RecordOrgProvider value={orgId}><DeviceBackupTab deviceId="d1" /></RecordOrgProvider>);
// The list draws each row twice, as a table row and as a card for a narrow screen.
const row = async (id: string) => within((await screen.findAllByTestId(`restore-point-links-${id}`))[0]!);

beforeEach(() => {
  vi.clearAllMocks();
  may('*:*');
  useOrgStore.setState({ currentOrgId: OWN, organizations: [{ id: OWN, name: 'Own' }, { id: OTHER, name: 'Other Ltd' }] as never });
  jobs = [job(1)];
  points = [point('s-1'), point('s-2')];
  active = [];
  cancel = async () => respond({ id: 'live', status: 'cancelled' });
  fetchMock.mockImplementation(async (input: string) => {
    const url = new URL(input, 'http://x');
    if (url.pathname.endsWith('/cancel')) return cancel();
    if (url.pathname.startsWith('/backup/status')) return respond({ data: { protected: true, activeJobs: active } });
    if (url.pathname === '/backup/jobs') return respond({ data: jobs.slice(0, Number(url.searchParams.get('limit'))) });
    if (url.pathname === '/backup/snapshots') return respond({ data: points });
    return respond({ data: [] });
  });
});

describe('a restore point on the device record (S12)', () => {
  it('offers Browse files and Restore in each row, for that restore point', async () => {
    show();
    for (const id of ['s-1', 's-2']) {
      const links = await row(id);
      const browse = links.getByRole('link', { name: new RegExp(`^Browse files: Point ${id}`) });
      const restore = links.getByRole('link', { name: new RegExp(`^Restore: Point ${id}`) });
      const [path, hash] = browse.getAttribute('href')!.split('#');
      expect(path).toBe('/backup');
      expect(parseHashGrammar(hash!, ['snapshots'])).toMatchObject({ tab: 'snapshots', params: { snapshot: [id] } });
      const [restorePath, restoreHash] = restore.getAttribute('href')!.split('#');
      expect(restorePath).toBe('/backup');
      expect(parseRestoreHash(restoreHash!)).toEqual({ snapshotId: id, paths: [] });
    }
  });

  it('opens the page at once when the header stands on the organization of the device', async () => {
    show();
    fireEvent.click((await row('s-2')).getByRole('link', { name: /^Restore/ }));
    expect(navigateTo).toHaveBeenCalledWith('/backup#restore?snapshot=s-2');
    expect(applyOrgSwitch).not.toHaveBeenCalled();
  });

  it.each([['another organization', OWN], ['all organizations', null]])('switches to the organization of the device first when the header stands on %s', async (_name, current) => {
    useOrgStore.setState({ currentOrgId: current });
    show(OTHER);
    fireEvent.click((await row('s-1')).getByRole('link', { name: /^Browse files/ }));
    expect(applyOrgSwitch).toHaveBeenCalledWith(OTHER, 'Switched to Other Ltd', '/backup#snapshots&snapshot=s-1');
    expect(navigateTo).not.toHaveBeenCalled();
  });

  it('leaves a click with Ctrl to the browser', async () => {
    show(OTHER);
    fireEvent.click((await row('s-1')).getByRole('link', { name: /^Browse files/ }), { ctrlKey: true });
    expect(applyOrgSwitch).not.toHaveBeenCalled();
    expect(navigateTo).not.toHaveBeenCalled();
  });

  it('offers no Restore to a person who may not start one', async () => {
    may('backup:read');
    show();
    const links = await row('s-1');
    expect(links.getByRole('link', { name: /^Browse files/ })).toBeInTheDocument();
    expect(links.queryByRole('link', { name: /^Restore/ })).toBeNull();
  });

  it('offers neither without the permission to read backups', async () => {
    may('organizations:read', 'devices:execute');
    show();
    expect((await screen.findAllByText('Point s-1')).length).toBeGreaterThan(0);
    expect(screen.queryByTestId('restore-point-links-s-1')).toBeNull();
  });

  it.each(['database', 'application'])('offers no file restore for a %s backup', async (backupType) => {
    points = [point('s-1', { backupType })];
    show();
    const links = await row('s-1');
    expect(links.getByRole('link', { name: /^Browse files/ })).toBeInTheDocument();
    expect(links.queryByRole('link', { name: /^Restore/ })).toBeNull();
  });
});

describe('the job history on the device record (S12)', () => {
  const rows = () => screen.getAllByTestId('device-backup-job-status');

  it('says that it shows the newest 20, and links to exactly the jobs of this device', async () => {
    window.history.replaceState(null, '', '/devices/d1#backup');
    jobs = Array.from({ length: 45 }, (_, n) => job(n));
    show();
    const note = await screen.findByTestId('device-backup-jobs-limit');
    expect(rows()).toHaveLength(20);
    expect(note).toHaveTextContent('These are the newest 20 jobs; older ones are not shown.');
    const link = within(note).getByRole('link', { name: `All backup jobs of ${DEVICE}` });
    const [path, hash] = link.getAttribute('href')!.split('#');
    expect(path).toBe('/backup');
    expect(parseHashGrammar(hash!, ['overview']).tab).toBe('overview');
    const list = parseListHash(`#${hash}`, { ...BACKUP_JOBS_HASH, knownTabs: ['overview'] });
    expect(list.search).toBe('');
    const opened = (deviceId: string) => matchesBackupJob({ deviceId, status: 'failed', configName: DEVICE, deviceName: DEVICE }, list);
    expect([opened('d1'), opened('d2')]).toEqual([true, false]);
  });

  it('says nothing when the 20 are all there are', async () => {
    jobs = Array.from({ length: 20 }, (_, n) => job(n));
    show();
    await row('s-1');
    expect(rows()).toHaveLength(20);
    expect(screen.queryByTestId('device-backup-jobs-limit')).toBeNull();
  });
});

describe('Stop on the running backup (S19)', () => {
  const stop = async () => fireEvent.click(await screen.findByTestId('device-backup-active-job-stop'));
  beforeEach(() => { active = [live()]; });

  it('asks first, with the name of the device, and sends nothing until then', async () => {
    show();
    await stop();
    const question = await screen.findByTestId('device-backup-stop-dialog');
    expect(question).toHaveTextContent('Stop 1 backup job?');
    expect(question).toHaveTextContent(`The queued or running backup of ${DEVICE} will be stopped.`);
    expect(cancels()).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByTestId('device-backup-stop-dialog')).toBeNull());
    expect(cancels()).toHaveLength(0);
  });

  it('stops once confirmed, and says so', async () => {
    cancel = async () => { active = []; return respond({ id: 'live', status: 'cancelled' }); };
    show();
    await stop();
    const confirm = await screen.findByTestId('device-backup-stop-confirm');
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'success', message: '1 stopped' }));
    expect(cancels().map(([url]) => url)).toEqual(['/backup/jobs/live/cancel']);
    await waitFor(() => expect(screen.queryByTestId('device-backup-stop-dialog')).toBeNull());
  });

  it('says that the stop did not reach the device', async () => {
    cancel = async () => respond({ id: 'live', status: 'cancelled', warning: 'not sent' });
    show();
    await stop();
    fireEvent.click(await screen.findByTestId('device-backup-stop-confirm'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({
      type: 'warning', message: '1 stopped', detail: '1 stopped without reaching the device, which may still be uploading',
    }));
  });

  it('withdraws the question when the backup ends while it is open, and does not ask about the next one', async () => {
    show();
    await stop();
    await screen.findByTestId('device-backup-stop-dialog');
    active = [live('next')];
    await act(async () => { fireEvent.click(screen.getByText('Refresh')); });
    await waitFor(() => expect(screen.queryByTestId('device-backup-stop-dialog')).toBeNull());
    expect(screen.getByTestId('device-backup-active-job')).toBeInTheDocument();
    expect(cancels()).toHaveLength(0);
  });

  const pressStop = async (n = 0) => {
    const buttons = await screen.findAllByTestId('device-backup-active-job-stop');
    buttons[n]!.focus();
    fireEvent.keyDown(buttons[n]!, { key: 'Enter' });
    fireEvent.click(buttons[n]!);
  };

  it('leaves the focus on a heading, not on the page, when the stopped backup has gone', async () => {
    cancel = async () => { active = []; return respond({ id: 'live', status: 'cancelled' }); };
    show();
    await pressStop();
    const confirm = await screen.findByTestId('device-backup-stop-confirm');
    confirm.focus();
    fireEvent.click(confirm);
    await waitFor(() => expect(screen.queryByTestId('device-backup-active-job')).toBeNull());
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Job History' })).toHaveFocus());
  });

  it('does the same when the question closes by itself because the backup ended', async () => {
    show();
    await pressStop();
    (await screen.findByTestId('device-backup-stop-confirm')).focus();
    active = [];
    await act(async () => { fireEvent.click(screen.getByText('Refresh')); });
    await waitFor(() => expect(screen.queryByTestId('device-backup-stop-dialog')).toBeNull());
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Job History' })).toHaveFocus());
  });

  it('goes on in the card while another backup still runs there', async () => {
    active = [live(), live('second')];
    cancel = async () => { active = [live('second')]; return respond({ id: 'live', status: 'cancelled' }); };
    show();
    await pressStop();
    const confirm = await screen.findByTestId('device-backup-stop-confirm');
    confirm.focus();
    fireEvent.click(confirm);
    await waitFor(() => expect(screen.getAllByTestId('device-backup-active-job')).toHaveLength(1));
    await waitFor(() => expect(screen.getByTestId('device-backup-active-jobs')).toContainElement(document.activeElement as HTMLElement));
  });

  it('keeps the focus on Stop while the answer is under way, and asks nothing twice', async () => {
    active = [live(), live('second')];
    let answer!: (r: Response) => void;
    cancel = () => new Promise((resolve) => { answer = resolve; });
    show();
    await pressStop();
    fireEvent.click(await screen.findByTestId('device-backup-stop-confirm'));
    const [first, second] = screen.getAllByTestId('device-backup-active-job-stop');
    for (const button of [first!, second!]) {
      expect(button).not.toBeDisabled();
      expect(button).toHaveAttribute('aria-disabled', 'true');
    }
    fireEvent.click(second!);
    expect(screen.getAllByTestId('device-backup-stop-dialog')).toHaveLength(1);
    await act(async () => answer(respond({ id: 'live', status: 'cancelled' })));
    await waitFor(() => expect(screen.queryByTestId('device-backup-stop-dialog')).toBeNull());
    expect(cancels().map(([url]) => url)).toEqual(['/backup/jobs/live/cancel']);
  });

  it('asks about "this device" while its name is not known', async () => {
    jobs = [];
    points = [];
    show();
    await stop();
    expect(await screen.findByTestId('device-backup-stop-dialog')).toHaveTextContent('The queued or running backup of this device will be stopped.');
  });

  it('offers no Stop to a person who may not run anything on devices', async () => {
    may('backup:read');
    show();
    await screen.findByTestId('device-backup-active-job');
    expect(screen.queryByTestId('device-backup-active-job-stop')).toBeNull();
  });
});
