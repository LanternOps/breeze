import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import BackupHealthOverview from './BackupHealthOverview';
import { showToast } from '../shared/Toast';
import { navigateTo } from '@/lib/navigation';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('../shared/Toast', async (importOriginal) => ({ ...(await importOriginal<object>()), showToast: vi.fn() }));
vi.mock('@/lib/navigation', async (importOriginal) => ({ ...(await importOriginal<object>()), navigateTo: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);
const toast = vi.mocked(showToast);
const res = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, statusText: '', headers: new Headers(), json: async () => payload }) as unknown as Response;

const row = (id: string, o: Record<string, unknown> = {}) => ({
  key: `breeze:${id}`, source: 'breeze', providerKey: null, providerLabel: null, orgId: 'org-1', orgName: 'Acme', siteId: 's1',
  deviceId: id, name: id.toUpperCase(), computerName: null, osType: 'server', accountType: 'endpoint', status: 'completed',
  health: 'healthy', recency: 'under_24h', covered: true, stale: false, lastSuccessAt: null, lastSessionAt: null,
  selectedBytes: null, usedBytes: null, errorsCount: 0, dataSources: [], history28d: [], agentOnline: true, ...o,
});
const COVE = row('cove1', { key: 'provider:cove1', source: 'provider', providerKey: 'cove', providerLabel: 'Cove Data Protection' });
const CLOUD = row('m365', { key: 'provider:m365', source: 'provider', providerKey: 'cove', deviceId: null, accountType: 'm365', dataSources: ['m365_mail'] });
const summary = {
  endpoints: { total: 10, covered: 6, uncovered: 4 }, providerOnly: 0, m365Accounts: 0, byStatus: { completed: 6 },
  byHealth: { healthy: 6, warning: 0, critical: 0, unknown: 0 }, byRecency: { under_24h: 6, under_48h: 0, over_48h: 0, never: 0 },
};

let rows: Array<ReturnType<typeof row>>;
type Options = { beforeSend?: () => void; onAnswer?: (status: number) => void; orgIdOverride?: string; method?: string };
/** What the start of a device answers; a function may also throw, or never come back. */
let onStart: (id: string) => Response | Promise<Response>;
let leaves = true;

const RUN = '/backup/jobs/run/';
const starts = () => fetchMock.mock.calls.filter(([url]) => String(url).startsWith(RUN));
const started = () => starts().map(([url]) => String(url).slice(RUN.length));
const listReads = () => fetchMock.mock.calls.filter(([url]) => String(url).startsWith('/backup/health/devices?')).length;
const lastToast = () => toast.mock.calls.at(-1)![0];
const table = () => within(screen.getByTestId('backup-health-table'));
const tick = (key: string) => fireEvent.click(table().getByTestId(`backup-health-table-row-${key}`).querySelector('input[type="checkbox"]')!);
const inline = (key: string) => table().queryByTestId(`backup-health-inline-backUp-${key}`);
const bulk = () => screen.queryByTestId('backup-health-bulk');
const backUpSelected = () => within(bulk()!).getByRole('button', { name: /Back up now/ });
const question = () => screen.findByTestId('backup-health-run-question');
const confirm = () => fireEvent.click(screen.getByTestId('backup-health-run-confirm'));
const signIn = (permissions: object[] = [{ resource: 'devices', action: 'execute' }], id = 'u1') =>
  useAuthStore.setState({ user: { id, permissions } as never, preferencesUnread: false } as never);
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

const show = async (orgId: string | null = 'org-1') => {
  const view = render(<BackupHealthOverview orgId={orgId} />);
  await waitFor(() => expect(table().getAllByTestId(/^backup-health-table-row-/)).not.toHaveLength(0));
  return view;
};

beforeEach(() => {
  fetchMock.mockReset();
  toast.mockReset();
  vi.mocked(navigateTo).mockReset();
  window.localStorage.clear();
  window.history.replaceState(null, '', '/backup');
  signIn();
  leaves = true;
  rows = [row('srv01'), row('srv02')];
  onStart = () => res({ jobs: [{}], jobCount: 1 }, 201);
  fetchMock.mockImplementation(async (url, options) => {
    if (!String(url).startsWith(RUN)) {
      return res({ data: { rows, summary, nextCursor: null, orderedBy: { sort: 'device', order: 'asc' } } });
    }
    const { beforeSend, onAnswer } = (options ?? {}) as Options;
    if (leaves) beforeSend?.();
    const answer = await onStart(String(url).slice(RUN.length));
    onAnswer?.(answer.status);
    return answer;
  });
});
afterEach(() => {
  vi.useRealTimers();
  useAuthStore.setState({ user: null } as never);
});

describe('Back up now, for one row', () => {
  it('starts the device of the row in its own organization and says so', async () => {
    rows = [row('srv01', { orgId: 'org-7' })];
    await show(null);
    expect(inline('breeze:srv01')).toHaveAccessibleName('SRV01: Back up now');
    fireEvent.click(inline('breeze:srv01')!);
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    expect(lastToast()).toMatchObject({ type: 'success', message: 'SRV01: Backup started for this device.' });
    expect(starts()).toHaveLength(1);
    expect(starts()[0]![1]).toMatchObject({ method: 'POST', orgIdOverride: 'org-7' });
    expect(screen.queryByTestId('backup-health-run-question')).toBeNull();
  });

  it.each([
    ['offline', { code: 'offline', error: 'Device is offline, cannot execute backup' }, 409, 'error', "SRV01: Backups start only when the device's status is Online. Try again when it is."],
    ['already running', { code: 'already_running', error: 'x' }, 409, 'info', 'SRV01: A backup is already running for this device.'],
    ['the next part is not due', { code: 'seed_not_due', error: 'x', jobIds: [] }, 409, 'error', 'SRV01: Seeding is not due to continue yet.'],
    ['the next part is not due, the rest started', { code: 'seed_not_due', error: 'x', jobIds: ['j1'] }, 409, 'info', 'SRV01: Seeding is not due to continue yet. The other backups started.'],
    ['no policy', { error: 'No backup config available' }, 400, 'error', 'SRV01: No backup config available'],
    ['no access to its site', { error: 'Access to this site denied' }, 403, 'error', 'SRV01: Access to this site denied'],
    ['gone', { error: 'Device not found' }, 404, 'error', 'SRV01: Device not found'],
    ['the job was not made', { error: 'Failed to create backup job' }, 500, 'error', 'SRV01: Failed to create backup job'],
    ['some jobs started', { error: 'x', jobIds: ['j1'] }, 502, 'warning', '1 device started only in part: SRV01'],
    ['a gateway without the server', { error: 'Bad gateway' }, 502, 'warning', '1 device gave no answer, so its backup may have started: SRV01'],
    ['MFA is needed', { code: 'MFA_REQUIRED', error: 'MFA required' }, 403, 'error', expect.stringMatching(/^SRV01: .*(MFA|multi-factor)/i)],
  ])('says what the server answered: %s', async (_, body, status, type, message) => {
    onStart = () => res(body, status);
    await show();
    fireEvent.click(inline('breeze:srv01')!);
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    expect(lastToast()).toMatchObject({ type, message });
  });

  it('says "not known" and not "failed" when the answer is lost', async () => {
    onStart = () => { throw new TypeError('Failed to fetch'); };
    await show();
    fireEvent.click(inline('breeze:srv01')!);
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    expect(lastToast()).toMatchObject({ type: 'warning', message: '1 device gave no answer, so its backup may have started: SRV01' });
  });

  it.each([
    ['cannot be read', () => ({ ...res(null), json: async () => { throw new SyntaxError('Unexpected end of JSON input'); } }) as unknown as Response],
    ['is empty', () => res(null)],
    ['is no object', () => res('<html>')],
  ])('says the same when the answer is a success whose body %s', async (_, answer) => {
    onStart = answer;
    await show();
    fireEvent.click(inline('breeze:srv01')!);
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    expect(lastToast()).toMatchObject({ type: 'warning', message: '1 device gave no answer, so its backup may have started: SRV01' });
  });

  it('says the same when no answer comes within half a minute', async () => {
    await show();
    onStart = () => new Promise(() => {});
    vi.useFakeTimers();
    fireEvent.click(inline('breeze:srv01')!);
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(toast).toHaveBeenCalledTimes(1);
    expect(lastToast()).toMatchObject({ type: 'warning', message: expect.stringContaining('may have started') });
  });

  it('says that nothing was sent when the session could not be renewed, and nothing when it is over', async () => {
    leaves = false;
    onStart = () => { throw Object.assign(new Error('x'), { name: 'AuthThrottledError' }); };
    await show();
    fireEvent.click(inline('breeze:srv01')!);
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    expect(lastToast()).toMatchObject({ type: 'error', message: 'SRV01: Could not start the backups. Please try again.' });
    onStart = () => res({}, 401);
    fireEvent.click(inline('breeze:srv01')!);
    await settle();
    expect(toast).toHaveBeenCalledTimes(1);
  });

  it('is not sent twice while the first answer is awaited', async () => {
    let answer!: (r: Response) => void;
    onStart = () => new Promise((resolve) => { answer = resolve; });
    await show();
    fireEvent.click(inline('breeze:srv01')!);
    await waitFor(() => expect(inline('breeze:srv01')).toHaveAttribute('title', 'The server is being asked to start this backup.'));
    fireEvent.click(inline('breeze:srv01')!);
    await settle();
    expect(starts()).toHaveLength(1);
    await act(async () => answer(res({ jobCount: 1 }, 201)));
    await waitFor(() => expect(inline('breeze:srv01')).not.toHaveAttribute('aria-disabled'));
  });
});

describe('After a start the list is read again', () => {
  it('once, quietly, and the row says what the server says', async () => {
    await show();
    const before = listReads();
    rows = [row('srv01', { status: 'in_progress', lastSuccessAt: '2026-12-01T00:00:00.000Z' }), row('srv02')];
    fireEvent.click(inline('breeze:srv01')!);
    await waitFor(() => expect(table().getByTestId('backup-health-status-breeze:srv01')).toHaveTextContent('In process'));
    await settle();
    expect(listReads()).toBe(before + 1);
  });

  it('keeps the rows, without an error, when that read fails', async () => {
    await show();
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url, options) => (String(url).startsWith(RUN) ? answer(url, options) : res({}, 500)));
    const before = listReads();
    fireEvent.click(inline('breeze:srv01')!);
    await waitFor(() => expect(listReads()).toBe(before + 1));
    await settle();
    expect(screen.queryByTestId('backup-health-error')).toBeNull();
    expect(table().getByTestId('backup-health-table-row-breeze:srv01')).toBeInTheDocument();
  });

  it('also when another page and another filter are on screen by then', async () => {
    rows = Array.from({ length: 60 }, (_, i) => row(`m${String(i + 1).padStart(2, '0')}`));
    let answer!: (r: Response) => void;
    onStart = () => new Promise((resolve) => { answer = resolve; });
    await show();
    fireEvent.click(inline('breeze:m01')!);
    await settle();
    fireEvent.click(screen.getByTestId('backup-health-pager-next'));
    await settle();
    let before = listReads();
    await act(async () => answer(res({ jobCount: 1 }, 201)));
    await waitFor(() => expect(listReads()).toBe(before + 1));
    fireEvent.click(inline('breeze:m51')!);
    await settle();
    fireEvent.change(screen.getByTestId('backup-health-filter-health'), { target: { value: 'healthy' } });
    await settle();
    before = listReads();
    await act(async () => answer(res({ jobCount: 1 }, 201)));
    await waitFor(() => expect(listReads()).toBe(before + 1));
  });

  it('with every part that is loaded, and again when "Load more" overtook it', async () => {
    const part = (n: number) => row(`p${n}`);
    const answer = fetchMock.getMockImplementation()!;
    let quiet: Promise<void> | null = null;
    fetchMock.mockImplementation(async (url, options) => {
      if (String(url).startsWith(RUN)) return answer(url, options);
      const cursor = Number(new URLSearchParams(String(url).split('?')[1]).get('cursor') ?? 0);
      if (cursor === 0 && quiet) await quiet;
      return res({ data: { rows: [part(cursor)], summary, nextCursor: cursor < 2 ? String(cursor + 1) : null, orderedBy: { sort: 'device', order: 'asc' } } });
    });
    await show();
    const cursors = () => fetchMock.mock.calls.filter(([url]) => !String(url).startsWith(RUN)).map(([url]) => new URLSearchParams(String(url).split('?')[1]).get('cursor'));
    let release!: () => void;
    quiet = new Promise((resolve) => { release = resolve; });
    fireEvent.click(inline('breeze:p0')!);
    await waitFor(() => expect(cursors()).toEqual([null, null]));
    fireEvent.click(screen.getByTestId('backup-health-load-more'));
    await waitFor(() => expect(table().getByTestId('backup-health-table-row-breeze:p1')).toBeInTheDocument());
    await act(async () => { quiet = null; release(); });
    await waitFor(() => expect(cursors()).toEqual([null, null, '1', null, '1']));
    await settle();
    expect(cursors()).toHaveLength(5);
    expect(table().getByTestId('backup-health-table-row-breeze:p1')).toBeInTheDocument();
  });

  it('says so when the list of another filter could not be read either', async () => {
    await show();
    const answers: Array<(r: Response) => void> = [];
    const usual = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url, options) => (String(url).startsWith(RUN) ? usual(url, options) : new Promise((resolve) => { answers.push(resolve); })));
    fireEvent.click(inline('breeze:srv01')!);
    await waitFor(() => expect(answers).toHaveLength(1));
    fireEvent.change(screen.getByTestId('backup-health-filter-health'), { target: { value: 'critical' } });
    await settle();
    await act(async () => { answers.forEach((answer) => answer(res({}, 500))); });
    expect(await screen.findByText('Could not load backup health')).toBeInTheDocument();
  });

  it('not when the server refused', async () => {
    onStart = () => res({ code: 'offline', error: 'x' }, 409);
    await show();
    const before = listReads();
    fireEvent.click(inline('breeze:srv01')!);
    await waitFor(() => expect(toast).toHaveBeenCalled());
    await settle();
    expect(listReads()).toBe(before);
  });
});

describe('Who sees what', () => {
  it('offers no start and no checkbox without the permission, but still the links', async () => {
    signIn([{ resource: 'devices', action: 'read' }]);
    await show();
    expect(inline('breeze:srv01')).toBeNull();
    expect(screen.queryByText('Back up now')).toBeNull();
    expect(table().queryByRole('checkbox')).toBeNull();
    fireEvent.click(table().getByTestId('backup-health-menu-breeze:srv01'));
    expect(await screen.findByText('Open the Backup tab')).toBeInTheDocument();
    expect(screen.queryByText('Back up now')).toBeNull();
  });

  it('offers it only on a device that Breeze backs up', async () => {
    rows = [row('srv01'), COVE, CLOUD];
    await show();
    expect(inline('breeze:srv01')).not.toBeNull();
    expect(inline('provider:cove1')).toBeNull();
    expect(inline('provider:m365')).toBeNull();
    expect(table().getByTestId('backup-health-menu-provider:cove1')).toBeInTheDocument();
    expect(table().queryByTestId('backup-health-menu-provider:m365')).toBeNull();
  });

  it.each([['Open the Backup tab', '/devices/srv01#backup'], ['Open the device', '/devices/srv01']])('"%s" opens %s', async (label, address) => {
    await show();
    fireEvent.click(table().getByTestId('backup-health-menu-breeze:srv01'));
    fireEvent.click(await screen.findByText(label));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith(address));
  });
});

describe('Back up now, for several rows', () => {
  it('asks once with the number and the names, says who is left out and why, and starts only the others', async () => {
    rows = [row('srv01'), row('srv02', { agentOnline: false, orgId: 'org-2' }), COVE, CLOUD];
    await show(null);
    for (const { key } of rows) tick(key);
    fireEvent.click(backUpSelected());
    const asked = await question();
    expect(asked).toHaveTextContent('Start a backup on 2 devices now?');
    expect(asked).toHaveTextContent('SRV01, SRV02');
    expect(asked).toHaveTextContent('1 of them was offline when this list was read.');
    expect(asked).toHaveTextContent('Not included: 1 selected row that another backup product protects.');
    expect(asked).toHaveTextContent('Not included: 1 selected cloud account, which is not a device.');
    expect(starts()).toHaveLength(0);
    confirm();
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    expect(started()).toEqual(['srv01', 'srv02']);
    expect(starts().map(([, options]) => (options as Options).orgIdOverride)).toEqual(['org-1', 'org-2']);
    expect(lastToast()).toMatchObject({ type: 'success', message: 'Backups: 2 started, 0 already running, 0 refused, 0 not known.' });
    expect(bulk()).toBeNull();
  });

  it('sends nothing on Cancel and keeps the ticks', async () => {
    await show();
    tick('breeze:srv01');
    tick('breeze:srv02');
    fireEvent.click(backUpSelected());
    await question();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(starts()).toHaveLength(0);
    expect(bulk()).toHaveTextContent('2 selected');
  });

  it('says why nothing can start when only cloud accounts are ticked', async () => {
    rows = [row('srv01'), CLOUD];
    await show();
    tick('provider:m365');
    expect(backUpSelected()).toHaveAttribute('aria-disabled', 'true');
    expect(bulk()).toHaveTextContent('This is a cloud account, not a device.');
  });

  it('ends with one message for every outcome, with the reasons', async () => {
    rows = ['a', 'b', 'c', 'd', 'e'].map((id) => row(id));
    onStart = (id) => {
      if (id === 'a') return res({ jobCount: 1 }, 201);
      if (id === 'b') return res({ code: 'already_running', error: 'x' }, 409);
      if (id === 'c') return res({ code: 'offline', error: 'x' }, 409);
      if (id === 'd') return res({ error: 'No backup config available' }, 400);
      throw new TypeError('Failed to fetch');
    };
    await show();
    for (const { key } of rows) tick(key);
    fireEvent.click(backUpSelected());
    await question();
    const before = listReads();
    confirm();
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    expect(lastToast()).toMatchObject({ type: 'warning', message: 'Backups: 1 started, 1 already running, 2 refused, 1 not known.', duration: 0 });
    for (const part of ['Device offline (1): C', 'No backup config available (1): D', 'may have started: E']) expect(lastToast().detail).toContain(part);
    expect(JSON.stringify(lastToast())).not.toMatch(/failed/i);
    await waitFor(() => expect(listReads()).toBe(before + 1));
  });

  it('asks five devices at a time at most and says how far it is', async () => {
    rows = Array.from({ length: 12 }, (_, i) => row(`m${String(i + 1).padStart(2, '0')}`));
    let open = 0;
    let most = 0;
    const answers: Array<() => void> = [];
    onStart = () => new Promise((resolve) => {
      open += 1;
      most = Math.max(most, open);
      answers.push(() => { open -= 1; resolve(res({ jobCount: 1 }, 201)); });
    });
    await show();
    for (const { key } of rows) tick(key);
    fireEvent.click(backUpSelected());
    await question();
    confirm();
    await waitFor(() => expect(answers).toHaveLength(5));
    await settle();
    expect(starts()).toHaveLength(5);
    await act(async () => answers.shift()!());
    await waitFor(() => expect(screen.getByTestId('backup-health-run-progress')).toHaveTextContent('Starting backups: 1 of 12 devices.'));
    // No second run beside it.
    tick('breeze:m12');
    expect(backUpSelected()).toHaveAttribute('aria-disabled', 'true');
    while (toast.mock.calls.length === 0) await act(async () => { answers.shift()?.(); await Promise.resolve(); });
    expect(most).toBe(5);
    expect(new Set(started()).size).toBe(12);
    expect(starts()).toHaveLength(12);
    expect(toast).toHaveBeenCalledTimes(1);
  });

  it('stops when the session needs MFA, and counts the rest as not sent', async () => {
    rows = Array.from({ length: 8 }, (_, i) => row(`m${i + 1}`));
    onStart = () => res({ code: 'MFA_REQUIRED', error: 'x' }, 403);
    await show();
    for (const { key } of rows) tick(key);
    fireEvent.click(backUpSelected());
    await question();
    confirm();
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    expect(starts().length).toBeLessThanOrEqual(5);
    expect(lastToast().message).toContain('multi-factor');
    expect(lastToast().message).toContain('8 not sent');
  });

  it('stops after five starts in a row without an answer', async () => {
    rows = Array.from({ length: 12 }, (_, i) => row(`m${i + 1}`));
    onStart = () => { throw new TypeError('Failed to fetch'); };
    await show();
    for (const { key } of rows) tick(key);
    fireEvent.click(backUpSelected());
    await question();
    confirm();
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    expect(starts().length).toBeLessThan(12);
    expect(lastToast().message).toMatch(/did not answer several times in a row\..* 0 refused, \d+ not known, [1-9]\d* not sent\./);
  });

  it('stops when the session is over, and counts the rest as not sent', async () => {
    rows = Array.from({ length: 8 }, (_, i) => row(`m${i + 1}`));
    onStart = () => res({}, 401);
    await show();
    for (const { key } of rows) tick(key);
    fireEvent.click(backUpSelected());
    await question();
    confirm();
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    expect(lastToast().message).toMatch(/Sign in again.* 0 not known, 8 not sent\./);
  });

  it('waits and asks again after "too many requests"', async () => {
    let asked = 0;
    onStart = (id) => (id === 'srv02' && (asked += 1) === 1
      ? { ...res({ error: 'Too many requests' }, 429), headers: new Headers({ 'Retry-After': '0' }) } as Response
      : res({ jobCount: 1 }, 201));
    await show();
    tick('breeze:srv01');
    tick('breeze:srv02');
    fireEvent.click(backUpSelected());
    await question();
    confirm();
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    expect(asked).toBe(2);
    expect(lastToast()).toMatchObject({ type: 'success', message: 'Backups: 2 started, 0 already running, 0 refused, 0 not known.' });
  });

  it('names a device whose next part is not due, and one that is being asked already', async () => {
    let answer!: (r: Response) => void;
    rows = [row('srv01'), row('srv02'), row('srv03')];
    onStart = (id) => (id === 'srv01' ? new Promise((resolve) => { answer = resolve; })
      : id === 'srv02' ? res({ code: 'seed_not_due', error: 'x', jobIds: ['j1'] }, 409) : res({ jobCount: 1 }, 201));
    await show();
    fireEvent.click(inline('breeze:srv01')!);
    await settle();
    for (const { key } of rows) tick(key);
    fireEvent.click(backUpSelected());
    const asked = await question();
    expect(asked).toHaveTextContent('Start a backup on 2 devices now?');
    expect(asked).toHaveTextContent('Not included: 1 selected device that is being asked to start already.');
    confirm();
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    expect(lastToast()).toMatchObject({ message: 'Backups: 2 started, 0 already running, 0 refused, 0 not known.', detail: 'The next part of the first backup is not due yet (1): SRV02.' });
    await act(async () => answer(res({ jobCount: 1 }, 201)));
  });

  it('goes on, and says how it ended, when the page shows something else', async () => {
    rows = Array.from({ length: 8 }, (_, i) => row(`m${i + 1}`));
    const answers: Array<() => void> = [];
    onStart = () => new Promise((resolve) => { answers.push(() => resolve(res({ jobCount: 1 }, 201))); });
    const { unmount } = await show();
    for (const { key } of rows) tick(key);
    fireEvent.click(backUpSelected());
    await question();
    confirm();
    await waitFor(() => expect(answers).toHaveLength(5));
    unmount();
    while (toast.mock.calls.length === 0) await act(async () => { answers.shift()?.(); await Promise.resolve(); });
    expect(lastToast().message).toContain('8 started');
  });

  it('sends nothing further and says nothing once another person is signed in', async () => {
    rows = Array.from({ length: 8 }, (_, i) => row(`m${i + 1}`));
    const answers: Array<(r: Response) => void> = [];
    onStart = () => new Promise((resolve) => { answers.push(resolve); });
    await show();
    for (const { key } of rows) tick(key);
    fireEvent.click(backUpSelected());
    await question();
    confirm();
    await waitFor(() => expect(answers).toHaveLength(5));
    await act(async () => { signIn(undefined, 'u2'); });
    await act(async () => { answers.forEach((answer) => answer(res({ jobCount: 1 }, 201))); });
    await settle();
    expect(starts()).toHaveLength(5);
    expect(toast).not.toHaveBeenCalled();
  });
});

describe('The ticks', () => {
  it('go with another order and with another person', async () => {
    await show();
    tick('breeze:srv01');
    expect(bulk()).not.toBeNull();
    fireEvent.click(screen.getByTestId('backup-health-table-sort-errors'));
    await waitFor(() => expect(bulk()).toBeNull());
    await settle();
    tick('breeze:srv01');
    expect(bulk()).not.toBeNull();
    act(() => signIn(undefined, 'u2'));
    await waitFor(() => expect(bulk()).toBeNull());
  });

  const many = () => Array.from({ length: 60 }, (_, i) => row(`m${String(i + 1).padStart(2, '0')}`));

  it('go with another filter, another organization and another page', async () => {
    rows = many();
    const { rerender } = await show();
    tick('breeze:m01');
    expect(bulk()).not.toBeNull();
    fireEvent.click(screen.getByTestId('backup-health-pager-next'));
    await waitFor(() => expect(bulk()).toBeNull());
    fireEvent.click(screen.getByTestId('backup-health-pager-prev'));
    await waitFor(() => expect(table().getByTestId('backup-health-table-row-breeze:m01')).toBeInTheDocument());
    expect(bulk()).toBeNull();

    tick('breeze:m01');
    fireEvent.change(screen.getByTestId('backup-health-filter-health'), { target: { value: 'healthy' } });
    await waitFor(() => expect(table().getByTestId('backup-health-table-row-breeze:m01')).toBeInTheDocument());
    expect(bulk()).toBeNull();

    tick('breeze:m01');
    rerender(<BackupHealthOverview orgId="org-2" />);
    await waitFor(() => expect(table().getByTestId('backup-health-table-row-breeze:m01')).toBeInTheDocument());
    expect(bulk()).toBeNull();
  });

  it('stay when the list is read again behind them, and so does an open question', async () => {
    const { rerender } = await show();
    tick('breeze:srv01');
    tick('breeze:srv02');
    fireEvent.click(backUpSelected());
    await question();
    const before = listReads();
    // One of them is gone from the list by now: the question still means the two that it named.
    rows = [row('srv01')];
    rerender(<BackupHealthOverview orgId="org-1" readAgain={2} />);
    await waitFor(() => expect(listReads()).toBe(before + 1));
    await waitFor(() => expect(table().queryByTestId('backup-health-table-row-breeze:srv02')).toBeNull());
    expect(await question()).toHaveTextContent('Start a backup on 2 devices now?');
    expect(bulk()).toHaveTextContent('1 selected');
    confirm();
    await waitFor(() => expect(started()).toEqual(['srv01', 'srv02']));
  });

  it('a question about another organization is closed', async () => {
    const { rerender } = await show();
    tick('breeze:srv01');
    fireEvent.click(backUpSelected());
    await question();
    rerender(<BackupHealthOverview orgId="org-2" />);
    await waitFor(() => expect(screen.queryByTestId('backup-health-run-question')).toBeNull());
    expect(starts()).toHaveLength(0);
  });
});
