import type { ReactNode } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import DeviceCompare from './DeviceCompare';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import ToastContainer from '../shared/Toast';
import { useFeaturesStore } from '../../stores/featuresStore';

const scope = vi.hoisted(() => ({ current: 'all' as 'all' | 'org' }));
const chart = vi.hoisted(() => ({
  rows: null as Record<string, number>[] | null,
  lines: [] as { name: string; dataKey: string | ((row: Record<string, number>) => unknown) }[],
}));

vi.mock('@/hooks/useOpensRecords', () => ({ useOpensRecords: () => ({ org: true, site: true }) }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
}));
vi.mock('../../hooks/useOrgScope', () => ({
  useOrgScope: () => ({ ready: true, status: 'resolved', scope: scope.current, orgId: null, org: null, error: null }),
}));
vi.mock('recharts', () => {
  const Nothing = () => null;
  return {
    ResponsiveContainer: ({ children }: { children: ReactNode }) => <div>{children}</div>,
    LineChart: ({ data, children }: { data: Record<string, number>[]; children: ReactNode }) => {
      chart.rows = data;
      chart.lines = [];
      return <div data-testid="chart">{children}</div>;
    },
    Line: (props: (typeof chart.lines)[number]) => {
      chart.lines.push(props);
      return null;
    },
    XAxis: Nothing, YAxis: Nothing, CartesianGrid: Nothing, Tooltip: Nothing, Legend: Nothing,
  };
});

const fetchMock = vi.mocked(fetchWithAuth);
const MINUTE = 60_000;
const NOW = Date.now();
const at = (minutesAgo: number) => new Date(NOW - minutesAgo * MINUTE).toISOString();
const sample = (minutesAgo: number, cpu: number) => ({
  timestamp: at(minutesAgo), cpuPercent: cpu, ramPercent: cpu + 1, diskPercent: cpu + 2,
});

const NAMES: Record<string, string> = { a: 'alpha', b: 'bravo', c: 'charlie' };
const detail = (id: string, extra: Record<string, unknown> = {}) => ({
  id, hostname: `${NAMES[id]}-host`, displayName: NAMES[id], orgId: `org-${id}`, orgName: `Customer ${id}`,
  osType: 'windows', osVersion: '11 Pro', status: 'online', agentVersion: '1.2.3',
  hardware: { cpuModel: 'Core i7', ramTotalMb: 16384, diskTotalGb: 512 },
  recentMetrics: [], ...extra,
});
const software = (...names: string[]) => ({
  data: names.map((name) => ({ id: name, name, version: '1' })),
  pagination: { page: 1, limit: 1000, total: names.length },
});
type PatchRow = [id: string, name: string, status: string, source?: string, markers?: Record<string, unknown>];
/** As the API answers: `patches` holds every record, `pending` alone carries the install markers. */
const patches = (...rows: PatchRow[]) => ({
  data: {
    patches: rows.map(([id, name, status, source = 'microsoft']) => ({ id, name, status, source })),
    pending: rows.filter(([, , status]) => status === 'pending')
      .map(([id, name, status, source = 'microsoft', markers]) => ({ id, name, status, source, installFailure: null, awaitingRestart: null, ...markers })),
  },
});

/** URL → body, or a number for a failing status. A test overrides single entries. */
let answers: Record<string, unknown>;

const reply = (body: unknown): Response => (typeof body === 'number'
  ? { ok: false, status: body, json: async () => ({ error: 'nope' }) }
  : { ok: true, status: 200, json: async () => body }) as unknown as Response;

const open = (ids: string) => {
  window.history.replaceState({}, '', `/devices/compare${ids ? `?ids=${ids}` : ''}`);
  return render(<DeviceCompare timezone="UTC" />);
};
/** The values the chart draws: per line name, one list for each unbroken run. */
const drawn = () => {
  const runs: Record<string, unknown[][]> = {};
  for (const line of chart.lines) {
    (runs[line.name] ??= []).push((chart.rows ?? [])
      .map((row) => (typeof line.dataKey === 'function' ? line.dataKey(row) : row[line.dataKey]))
      .filter((value) => value !== undefined));
  }
  return runs;
};
/** The item under the chart that names this device. */
const note = (name: string) => screen.getAllByRole('listitem').find((item) => item.textContent?.startsWith(`${name}:`));
const settled = () => screen.findByText('Specs at a glance');

beforeEach(() => {
  useFeaturesStore.setState({ loaded: true, configOk: true, previewFeatures: ['device_compare'] });
  scope.current = 'all';
  chart.rows = null;
  chart.lines = [];
  answers = {};
  for (const id of ['a', 'b', 'c']) {
    answers[`/devices/${id}`] = detail(id);
    answers[`/devices/${id}/software`] = software('Shared App', `Only ${id}`);
    answers[`/devices/${id}/patches`] = patches(['p1', 'KB1', 'installed']);
  }
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (input) => {
    const url = String(input);
    if (url.startsWith('/devices/options?')) {
      return reply({
        data: ['a', 'b', 'c'].map((id) => ({ id, hostname: `${NAMES[id]}-host`, displayName: NAMES[id], osType: 'windows', status: 'online', siteId: null, siteName: null, maintenanceUntil: id === 'c' ? new Date(Date.now() + 3_600_000).toISOString() : null })),
        page: { nextCursor: null, returned: 3, total: 3, hasMore: false, observedAt: at(0) },
      });
    }
    const answer = answers[url] ?? answers[url.split('?')[0]!];
    return reply(answer ?? 404);
  });
});

afterEach(() => vi.restoreAllMocks());

describe('performance chart', () => {
  it('draws nothing for a device without recorded values, and says so', async () => {
    answers['/devices/a'] = detail('a', { recentMetrics: [sample(1, 30), sample(2, 20)] });
    open('a,b');
    await settled();
    expect(drawn()).toEqual({ alpha: [[20, 30]] });
    expect((chart.rows ?? []).some((row) => 'b' in row)).toBe(false);
    expect(note('bravo')).toHaveTextContent('bravo: no data in the last 24 hours.');
  });

  it('draws no chart at all when no device has recorded values', async () => {
    open('a,b');
    await settled();
    expect(screen.queryByTestId('chart')).toBeNull();
    expect(chart.rows).toBeNull();
    expect(note('alpha')).toHaveTextContent('alpha: no data in the last 24 hours.');
    expect(note('bravo')).toHaveTextContent('bravo: no data in the last 24 hours.');
  });

  it('keeps each value at its own time, oldest first, whatever the other device recorded', async () => {
    answers['/devices/a'] = detail('a', { recentMetrics: [sample(1, 30), sample(3, 10)] });
    answers['/devices/b'] = detail('b', { recentMetrics: [sample(2, 77)] });
    open('a,b');
    await settled();
    expect(chart.rows).toEqual([
      { timestamp: Date.parse(at(3)), a: 10 },
      { timestamp: Date.parse(at(2)), b: 77 },
      { timestamp: Date.parse(at(1)), a: 30 },
    ]);
  });

  it('skips a sample whose value is missing instead of drawing zero', async () => {
    answers['/devices/a'] = detail('a', { recentMetrics: [sample(1, 30), { ...sample(2, 20), cpuPercent: null }] });
    open('a,b');
    await settled();
    expect(drawn()).toEqual({ alpha: [[30]] });
  });

  it('does not join the values on both sides of a long gap', async () => {
    answers['/devices/a'] = detail('a', { recentMetrics: [sample(1, 30), sample(2, 29), sample(200, 11), sample(201, 10)] });
    open('a,b');
    await settled();
    expect(drawn()).toEqual({ alpha: [[10, 11], [29, 30]] });
  });

  it('cuts to the chosen range, and says so when the range is longer than the record', async () => {
    // One sample every 5 minutes for three hours.
    const three = Array.from({ length: 37 }, (_, i) => sample(i * 5 + 1, i));
    answers['/devices/a'] = detail('a', { recentMetrics: three });
    answers['/devices/b'] = detail('b', { recentMetrics: [sample(100, 50)] });
    open('a,b');
    await settled();
    expect(drawn().alpha!.map((run) => run.length)).toEqual([37]); // the default six hours
    expect(note('alpha')).toHaveTextContent(/^alpha: the available data starts at .+, later than the start of this range\.$/);

    fireEvent.change(screen.getByRole('combobox', { name: 'Time range' }), { target: { value: '1h' } });
    expect(drawn().alpha!.map((run) => run.length)).toEqual([12]);
    expect(note('alpha')).toBeUndefined();
    expect(note('bravo')).toHaveTextContent('bravo: no data recorded in this range.');
  });
});

describe('a device that cannot be read', () => {
  it('is named with Retry and takes no part in the comparison', async () => {
    answers['/devices/b'] = 500;
    open('a,b,c');
    await settled();
    const failure = screen.getByRole('alert');
    expect(failure).toHaveTextContent('bravo could not be read and is left out of the comparison.');
    const heads = within(screen.getAllByRole('table')[0]!).getAllByRole('columnheader').map((cell) => cell.textContent);
    expect(heads).toHaveLength(3);
    expect(heads.join()).not.toContain('bravo');

    answers['/devices/b'] = detail('b');
    fireEvent.click(within(failure).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(within(screen.getAllByRole('table')[0]!).getAllByRole('columnheader')).toHaveLength(4));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('leaves nothing to compare when only one of two devices was read', async () => {
    answers['/devices/b'] = 404;
    open('a,b');
    expect(await screen.findByRole('alert')).toHaveTextContent('bravo could not be read');
    await waitFor(() => expect(screen.queryByText('Fetching comparison data...')).toBeNull());
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.queryByText('Specs at a glance')).toBeNull();
    expect(screen.getAllByText('Fewer than two of the selected devices could be read, so there is nothing to compare.').length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: 'Export CSV' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Export PDF' })).toBeDisabled();
  });
});

describe('specs', () => {
  it('shows memory and storage from the device answer', async () => {
    open('a,b');
    await settled();
    expect(screen.getAllByText('16.0 GB')).toHaveLength(2);
    expect(screen.getAllByText('512.0 GB')).toHaveLength(2);
  });

  it('says that a field was not reported', async () => {
    answers['/devices/b'] = detail('b', { hardware: null });
    open('a,b');
    await settled();
    expect(screen.getAllByText('Not reported')).toHaveLength(3); // CPU, RAM, disk
  });

  it('links each column head to the device, with its organization while all are in view', async () => {
    const { unmount } = open('a,b');
    await settled();
    const head = () => within(screen.getAllByRole('table')[0]!);
    expect(head().getByRole('link', { name: 'alpha' })).toHaveAttribute('href', '/devices/a');
    expect(head().getByRole('link', { name: 'Customer a' })).toHaveAttribute('href', '/organizations/org-a');
    unmount();

    scope.current = 'org';
    open('a,b');
    await settled();
    expect(head().getByRole('link', { name: 'alpha' })).toBeInTheDocument();
    expect(head().queryByRole('link', { name: 'Customer a' })).toBeNull();
  });
});

describe('software', () => {
  it('compares the software each device record lists', async () => {
    open('a,b');
    expect(await screen.findByText('Shared App')).toBeInTheDocument();
    expect(screen.getByText('Only a')).toBeInTheDocument();
    expect(screen.getByText('Only b')).toBeInTheDocument();
  });

  it('reads every page of a long inventory', async () => {
    const many = Array.from({ length: 1000 }, (_, i) => ({ name: `App ${i}` }));
    answers['/devices/a/software?limit=1000&page=1'] = { data: many, pagination: { page: 1, limit: 1000, total: 1001 } };
    answers['/devices/a/software?limit=1000&page=2'] = { data: [{ name: 'Zed Shared' }], pagination: { page: 2, limit: 1000, total: 1001 } };
    answers['/devices/b/software'] = software('Zed Shared');
    open('a,b');
    const common = (await screen.findByRole('heading', { name: 'Common software' })).parentElement!;
    expect(within(common).getByText('Zed Shared')).toBeInTheDocument();
  });

  it('never says "no shared software" after a failed read, and recovers on Retry', async () => {
    answers['/devices/a/software'] = software('Only a');
    answers['/devices/b/software'] = 500;
    open('a,b');
    const failure = await screen.findByRole('alert');
    expect(failure).toHaveTextContent('Could not load the software of bravo.');
    expect(screen.queryByText('No shared software detected.')).toBeNull();
    expect(screen.queryByText('Only a')).toBeNull();

    answers['/devices/b/software'] = software('Only b');
    fireEvent.click(within(failure).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('No shared software detected.')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
    // Only the failed read runs again.
    expect(fetchMock.mock.calls.filter(([url]) => String(url).startsWith('/devices/a/software'))).toHaveLength(1);
  });

  it('does not say "no shared software" while a read is still running', async () => {
    const settle: (() => void)[] = [];
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      if (String(input).startsWith('/devices/b/software')) await new Promise<void>((resolve) => settle.push(resolve));
      return answer(input, init);
    });
    answers['/devices/a/software'] = software('Only a');
    open('a,b');
    await settled();
    expect(await screen.findByText('Loading software...')).toBeInTheDocument();
    expect(screen.queryByText('No shared software detected.')).toBeNull();
    expect(screen.getByRole('button', { name: 'Export CSV' })).toBeDisabled();
    settle.forEach((resolve) => resolve());
    expect(await screen.findByText('No shared software detected.')).toBeInTheDocument();
  });

  it('says that no software is recorded when every inventory is empty', async () => {
    answers['/devices/a/software'] = software();
    answers['/devices/b/software'] = software();
    open('a,b');
    expect(await screen.findByText('No software recorded for these devices.')).toBeInTheDocument();
    expect(screen.queryByText('No shared software detected.')).toBeNull();
  });
});

describe('patches', () => {
  const patchCells = async (name: string) => {
    const cell = await screen.findByRole('cell', { name });
    return within(cell.closest('tr')!).getAllByRole('cell').slice(1).map((c) => c.textContent);
  };

  const card = async (name: string) => (await screen.findByRole('heading', { name })).parentElement!;

  it('shows each patch in the words of the Patches tab', async () => {
    answers['/devices/a/patches'] = patches(
      ['p1', 'KB1', 'installed'],
      ['p2', 'KB2', 'pending'],
      ['p3', 'KB3', 'pending', 'microsoft', { installFailure: { deviceCount: 1, error: 'on battery', failedAt: at(5) } }],
      ['p4', 'KB4', 'pending', 'microsoft', { awaitingRestart: { installedAt: at(5) } }],
    );
    open('a,b');
    expect(await patchCells('KB1')).toEqual(['Installed', 'Installed']);
    expect(await patchCells('KB2')).toEqual(['Pending', 'Not reported']);
    expect(await patchCells('KB3')).toEqual(['Install failed', 'Not reported']);
    expect(await patchCells('KB4')).toEqual(['Installed, reboot required', 'Not reported']);
    // The tab counts every pending record as pending, whatever its marker says.
    expect(await card('alpha')).toHaveTextContent(/^alpha1 installed3 pending$/);
  });

  it.each(['missing', 'skipped', 'failed'])('leaves out a record with the status %s, as the Patches tab does', async (status) => {
    answers['/devices/a/patches'] = patches(['p1', 'KB1', 'installed'], ['p2', 'KB2', status]);
    answers['/devices/b/patches'] = patches(['p1', 'KB1', status]);
    open('a,b');
    expect(await patchCells('KB1')).toEqual(['Installed', 'Not reported']);
    expect(screen.queryByRole('cell', { name: 'KB2' })).toBeNull();
    expect(screen.getByText('1 patches tracked')).toBeInTheDocument();
    expect(await card('alpha')).toHaveTextContent(/^alpha1 installed0 pending$/);
    // Only old records: the device was scanned, and nothing is outstanding.
    expect(await card('bravo')).toHaveTextContent(/^bravo0 installed0 pending$/);
    expect(screen.queryByText(/missing|skipped/i)).toBeNull();
  });

  it('lists a Linux package only where it is outstanding on a compared device', async () => {
    answers['/devices/a/patches'] = patches(['l1', 'openssl', 'installed', 'linux'], ['l2', 'bash', 'installed', 'linux']);
    answers['/devices/b/patches'] = patches(['l1', 'openssl', 'pending', 'linux'], ['l2', 'bash', 'installed', 'linux']);
    open('a,b');
    expect(await patchCells('openssl')).toEqual(['Installed', 'Pending']);
    expect(screen.queryByRole('cell', { name: 'bash' })).toBeNull();
  });

  it('knows an up-to-date Linux device from one without patch data', async () => {
    answers['/devices/a/patches'] = patches(['l2', 'bash', 'installed', 'linux']);
    answers['/devices/b/patches'] = patches();
    open('a,b');
    // The device record leaves installed Linux packages out of its count too.
    expect(await card('alpha')).toHaveTextContent(/^alpha0 installed0 pending$/);
    expect(await card('bravo')).toHaveTextContent('No patch data available.');
    expect(screen.getAllByText('No patch data available.')).toHaveLength(1);
  });

  it('names the device whose patches could not be read, with Retry', async () => {
    answers['/devices/b/patches'] = 500;
    open('a,b');
    const failure = await screen.findByRole('alert');
    expect(failure).toHaveTextContent('Could not load the patches of bravo.');
    expect(screen.queryByText('No patch data available.')).toBeNull();
    answers['/devices/b/patches'] = patches(['p1', 'KB1', 'pending']);
    fireEvent.click(within(failure).getByRole('button', { name: 'Retry' }));
    expect(await patchCells('KB1')).toEqual(['Installed', 'Pending']);
  });

  it('says that no patch data is available when no device has any', async () => {
    answers['/devices/a/patches'] = patches();
    answers['/devices/b/patches'] = patches();
    open('a,b');
    expect((await screen.findAllByText('No patch data available.')).length).toBeGreaterThan(0);
  });
});

it('has no configuration section', async () => {
  open('a,b');
  await settled();
  expect(screen.queryByText(/configuration/i)).toBeNull();
});

it('leaves the request time limit of fetchWithAuth in force', async () => {
  // fetchWithAuth sets its limit only when the caller passes no signal; without one a stalled read never fails.
  open('a,b');
  await settled();
  const reads = fetchMock.mock.calls.filter(([url]) => /^\/devices\/[ab]/.test(String(url)));
  expect(reads.length).toBeGreaterThanOrEqual(6);
  expect(reads.every(([, init]) => !init?.signal)).toBe(true);
});

describe('the address and what can be done from the page (#14905)', () => {
  it('keeps the devices, the measure and the time range in the hash, and reads them again', async () => {
    const { unmount } = open('a,b');
    await settled();
    fireEvent.click(screen.getByRole('button', { name: 'RAM' }));
    fireEvent.change(screen.getByRole('combobox', { name: 'Time range' }), { target: { value: '24h' } });
    expect(window.location.search).toBe('');
    expect(window.location.hash).toBe('#ids=a,b&metric=ram&range=24h');
    unmount();
    render(<DeviceCompare timezone="UTC" />);
    await settled();
    expect(screen.getByRole('combobox', { name: 'Time range' })).toHaveValue('24h');
    expect(screen.getByRole('button', { name: 'RAM' })).toHaveClass('bg-primary');
    expect(window.location.hash).toBe('#ids=a,b&metric=ram&range=24h');
  });

  it('shows the link to copy by hand when the browser refuses to copy it', async () => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: vi.fn().mockRejectedValue(new Error('no')) } });
    open('a,b');
    await settled();
    fireEvent.click(screen.getByRole('button', { name: 'Share link' }));
    expect(await screen.findByTestId('compare-share-link')).toHaveValue(window.location.href);
  });

  it('says why no PDF opens when the browser blocks the window', async () => {
    vi.stubGlobal('open', vi.fn(() => null));
    URL.createObjectURL = vi.fn(() => 'blob:x');
    URL.revokeObjectURL = vi.fn();
    render(<ToastContainer />);
    open('a,b');
    await settled();
    fireEvent.click(screen.getByRole('button', { name: 'Export PDF' }));
    expect(await screen.findByText(/browser blocked the window/)).toBeInTheDocument();
    vi.unstubAllGlobals();
  });
});

describe('the files', () => {
  const day = /\d{4}-\d{2}-\d{2}/;
  const names: string[] = [];
  beforeEach(() => {
    names.length = 0;
    URL.createObjectURL = vi.fn(() => 'blob:x');
    URL.revokeObjectURL = vi.fn();
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) { names.push(this.download); });
  });
  const save = async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Export CSV' }));
    await waitFor(() => expect(names).toHaveLength(1));
    return names[0];
  };

  it('names the CSV after the customer whose devices are compared, with the day', async () => {
    answers['/devices/b'] = detail('b', { orgId: 'org-a', orgName: 'Customer a' });
    open('a,b');
    await settled();
    expect(await save()).toMatch(new RegExp(`^customer-a-device-comparison-${day.source}\\.csv$`));
  });

  it('names no customer when the devices are of two', async () => {
    open('a,b');
    await settled();
    expect(await save()).toMatch(new RegExp(`^device-comparison-${day.source}\\.csv$`));
  });
});

describe('choosing devices', () => {
  it('clears on Clear all, and stays clear', async () => {
    open('a,b');
    await settled();
    fireEvent.click(screen.getByRole('button', { name: 'Clear all' }));
    await waitFor(() => expect(window.location.search + window.location.hash).toBe(''));
    expect(screen.getByText('Select at least two devices to start comparing.')).toBeInTheDocument();
    expect(screen.queryByText('Specs at a glance')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Remove / })).toBeNull();
  });

  it('shows the system and site of a device only when the device has them', async () => {
    const option = (id: string, osType: unknown, siteName: string | null) =>
      ({ id, hostname: id, displayName: null, osType, status: 'online', siteId: null, siteName });
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => (String(input).startsWith('/devices/options?')
      ? reply({
        data: [option('one', 'macos', 'Main site'), option('two', 'linux', null), option('three', null, 'Main site'), option('four', 'unknown', null)],
        page: { nextCursor: null, returned: 4, total: 4, hasMore: false, observedAt: at(0) },
      })
      : answer(input, init)));
    open('');
    const row = async (name: string) => (await screen.findByText(name)).closest('label')!;
    expect(await row('one')).toHaveTextContent(/^onemacOS · Main siteOnline$/);
    expect(await row('two')).toHaveTextContent(/^twoLinuxOnline$/);
    expect(await row('three')).toHaveTextContent(/^threeMain siteOnline$/);
    expect(await row('four')).toHaveTextContent(/^fourOnline$/);
  });

  it('chooses no device by itself when the address names none', async () => {
    open('');
    expect(await screen.findByText('alpha')).toBeInTheDocument();
    expect(screen.getByText('Select at least two devices to start comparing.')).toBeInTheDocument();
    expect(fetchMock.mock.calls.every(([url]) => !/^\/devices\/[abc]/.test(String(url)))).toBe(true);
  });

  it('reads only the added device when a third is chosen', async () => {
    open('a,b');
    await settled();
    fireEvent.click(screen.getByRole('checkbox', { name: /charlie/ }));
    await waitFor(() => expect(screen.getAllByRole('link', { name: 'charlie' }).length).toBeGreaterThan(0));
    expect(fetchMock.mock.calls.filter(([url]) => String(url) === '/devices/a')).toHaveLength(1);
  });
});

it('reads older device answers again when a device is added, so that one range fits all', async () => {
  open('a,b');
  await settled();
  const later = Date.now() + 70 * MINUTE;
  vi.spyOn(Date, 'now').mockReturnValue(later);
  answers['/devices/a'] = detail('a', { recentMetrics: [{ ...sample(0, 64), timestamp: new Date(later - MINUTE).toISOString() }] });
  fireEvent.click(screen.getByRole('checkbox', { name: /charlie/ }));
  await waitFor(() => expect(drawn()).toEqual({ alpha: [[64]] }));
});

it('links the device names in the selected list, the errors and the notes under the chart', async () => {
  answers['/devices/b/software'] = 500;
  answers['/devices/a/patches'] = 500;
  answers['/devices/b/patches'] = 500;
  answers['/devices/c'] = 404;
  open('a,b,c');
  await settled();
  await screen.findByText(/Could not load the patches/);
  const hrefs = (area: HTMLElement) => within(area).getAllByRole('link').map((link) => link.getAttribute('href'));
  const alert = (text: RegExp) => screen.getAllByRole('alert').find((item) => text.test(item.textContent ?? ''))!;
  expect(hrefs(screen.getByRole('heading', { name: 'Selected devices' }).parentElement!.parentElement!))
    .toEqual(['/devices/a', '/devices/b', '/devices/c']);
  expect(hrefs(alert(/^charlie could not be read/))).toEqual(['/devices/c']);
  expect(hrefs(alert(/^Could not load the software of bravo\./))).toEqual(['/devices/b']);
  expect(hrefs(alert(/^Could not load the patches of alpha, bravo\./))).toEqual(['/devices/a', '/devices/b']);
  expect(hrefs(note('alpha')!)).toEqual(['/devices/a']);
});

describe('exports', () => {
  let blobs: Blob[];
  beforeEach(() => {
    blobs = [];
    URL.createObjectURL = vi.fn((blob: Blob) => { blobs.push(blob); return 'blob:x'; }) as never;
    URL.revokeObjectURL = vi.fn();
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    vi.spyOn(window, 'open').mockReturnValue({ addEventListener: vi.fn() } as never);
  });
  const text = (blob: Blob) => new Promise<string>((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.readAsText(blob);
  });
  const exported = async () => {
    await waitFor(() => expect(screen.getByRole('button', { name: 'Export CSV' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Export CSV' }));
    // A table file is handed over a moment after the click.
    await waitFor(() => expect(blobs).toHaveLength(1));
    fireEvent.click(screen.getByRole('button', { name: 'Export PDF' }));
    return Promise.all(blobs.map(text));
  };

  it('hold what the page shows: devices read, their data, and what is missing', async () => {
    answers['/devices/a'] = detail('a', { recentMetrics: [sample(1, 31.26)] });
    answers['/devices/c'] = 500;
    answers['/devices/b/patches'] = patches(['p1', 'KB1', 'pending']);
    open('a,b,c');
    await settled();
    const files = await exported();
    expect(files).toHaveLength(2);
    for (const file of files) {
      for (const part of ['alpha', 'bravo', 'Customer a', 'Customer b', '16.0 GB', '512.0 GB', 'Shared App', 'Only a', 'Only b', 'KB1', 'Installed', 'Pending', '31.3%', 'bravo: no data in the last 24 hours.', 'charlie could not be read and is left out of the comparison.']) {
        expect(file).toContain(part);
      }
      for (const absent of ['Unknown', 'Config', 'Customer c', 'Only c']) expect(file).not.toContain(absent);
    }
  });

  it('say that a section could not be read instead of leaving it empty', async () => {
    answers['/devices/b/software'] = 500;
    open('a,b');
    await screen.findByText(/Could not load the software of/);
    for (const file of await exported()) {
      expect(file).toContain('Could not load the software of bravo.');
      expect(file).not.toContain('No shared software');
      expect(file).not.toContain('Only a');
    }
  });

  it('say so when the patches of a device could not be read', async () => {
    answers['/devices/b/patches'] = 500;
    open('a,b');
    await screen.findByText(/Could not load the patches of/);
    for (const file of await exported()) {
      expect(file).toContain('Could not load the patches of bravo.');
      expect(file).not.toContain('KB1');
    }
  });

  it('leave out stale patch records and use the words of the page', async () => {
    answers['/devices/a/patches'] = patches(['p1', 'KB1', 'installed'], ['p2', 'KB2', 'missing'],
      ['p3', 'KB3', 'pending', 'microsoft', { installFailure: { deviceCount: 1, error: null, failedAt: at(5) } }]);
    open('a,b');
    await screen.findByRole('cell', { name: 'KB1' });
    const files = await exported();
    expect(files).toHaveLength(2);
    for (const file of files) {
      expect(file).toContain('Install failed');
      expect(file).not.toContain('KB2');
      expect(file).not.toMatch(/missing/i);
    }
  });

  it('give the window of the PDF the language of the page and a title with the day', async () => {
    open('a,b');
    await settled();
    await exported();
    const doc = new DOMParser().parseFromString(await text(blobs[1]!), 'text/html');
    expect(doc.documentElement.lang).toBe('en');
    expect(doc.title).toMatch(/^Device Comparison Report - \d{4}-\d{2}-\d{2}$/);
  });

  it('follow the organization view of the page', async () => {
    scope.current = 'org';
    open('a,b');
    await settled();
    for (const file of await exported()) expect(file).not.toContain('Customer a');
  });
});

describe('the device picker', () => {
  const page = (rows: unknown[], hasMore = false) => ({
    data: rows, page: { nextCursor: hasMore ? 'next' : null, returned: rows.length, total: 60, hasMore, observedAt: at(0) },
  });
  const choice = (id: string) => ({ id, hostname: id, displayName: null, osType: 'linux', status: 'online', siteId: null, siteName: null });
  const optionsAnswer = (body: (query: URLSearchParams) => unknown) => {
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => (String(input).startsWith('/devices/options?')
      ? reply(body(new URLSearchParams(String(input).split('?')[1]))) : answer(input, init)));
  };

  it('offers the devices after the first page too', async () => {
    optionsAnswer((query) => (query.get('cursor') ? page([choice('last-one')]) : page([choice('first-one')], true)));
    open('');
    fireEvent.click(await screen.findByRole('button', { name: 'Load more' }));
    expect(await screen.findByRole('checkbox', { name: /last-one/ })).toBeInTheDocument();
  });

  it('compares a chosen device that the list does not offer, without an error', async () => {
    optionsAnswer(() => page([choice('a')]));
    open('a,b');
    await settled();
    expect(within(screen.getAllByRole('table')[0]!).getAllByRole('columnheader').map((cell) => cell.textContent).join()).toContain('bravo');
    expect(await screen.findByRole('checkbox', { name: /^a/ })).toBeChecked();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('counts a chosen device that the list does not offer toward the four', async () => {
    optionsAnswer(() => page([choice('one')]));
    open('a,b,c,d');
    expect(await screen.findByRole('checkbox', { name: /^one.*Limit reached/ })).toBeDisabled();
  });

  it('takes four devices and says why there is no fifth', async () => {
    optionsAnswer(() => page(['one', 'two', 'three', 'four', 'five'].map(choice)));
    open('');
    for (const name of ['one', 'two', 'three', 'four']) fireEvent.click(await screen.findByRole('checkbox', { name: new RegExp(`^${name}`) }));
    expect(screen.getByRole('checkbox', { name: /^five.*Limit reached/ })).toBeDisabled();
    await waitFor(() => expect(window.location.hash).toBe('#ids=one,two,three,four'));
  });

  it('keeps the search box and the comparison while a search reads again after no match', async () => {
    optionsAnswer((query) => page(query.get('search') === 'zz' ? [] : ['a', 'b'].map(choice)));
    open('');
    const box = await screen.findByRole('searchbox');
    fireEvent.change(box, { target: { value: 'zz' } });
    await screen.findByText('No devices found.');
    fireEvent.change(box, { target: { value: 'z' } });
    expect(screen.getByRole('searchbox')).toBe(box);
  });
});

it('the device picker shows a device whose maintenance lease runs as in maintenance', async () => {
  open('');
  const badge = await screen.findByText('Maintenance');
  expect(badge.closest('label')).toHaveTextContent(NAMES.c!);
  expect(screen.getAllByText('Online')).toHaveLength(2);
});

describe('the menu of a compared device', () => {
  const openMenu = async (id: string) => {
    fireEvent.click(await screen.findByTestId(`compare-device-actions-${id}`));
    return screen.findByRole('menu');
  };
  const compared = () => window.location.hash;

  beforeEach(() => {
    useAuthStore.setState({ user: { permissions: [{ resource: '*', action: '*' }] } as never });
  });

  it('of a removed device stays with it, so that Restore can be reached', async () => {
    answers['/devices/a'] = detail('a', { status: 'decommissioned' });
    open('a,b');
    await settled();
    const menu = await openMenu('a');
    expect(within(menu).getByRole('menuitem', { name: 'Restore' })).toBeEnabled();
    expect(compared()).toContain('ids=a,b');
  });

  it('takes the device out once it changes to removed, and once it is gone', async () => {
    open('a,b,c');
    await settled();
    await openMenu('a');
    fireEvent.click(screen.getByTestId('compare-device-actions-a'));
    answers['/devices/a'] = detail('a', { status: 'decommissioned' });
    fireEvent.click(screen.getByTestId('compare-device-actions-a'));
    await waitFor(() => expect(compared()).toContain('ids=b,c'));

    await openMenu('b');
    fireEvent.click(screen.getByTestId('compare-device-actions-b'));
    answers['/devices/b'] = 404;
    fireEvent.click(screen.getByTestId('compare-device-actions-b'));
    await waitFor(() => expect(compared()).toContain('ids=c'));
    expect(compared()).not.toContain('b,c');
  });

  it('asks about two refused deletions one after the other, each with its own organization', async () => {
    const refused = { ok: false, status: 409, json: async () => ({ error: 'no', code: 'UNINSTALL_NOT_CONFIRMED', uninstallState: 'none' }) } as unknown as Response;
    const read = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => (init?.method === 'DELETE' ? refused : read(input, init)));
    for (const id of ['a', 'b']) answers[`/devices/${id}`] = detail(id, { status: 'decommissioned', hostname: 'pc-1' });
    open('a,b');
    await settled();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], shouldAdvanceTime: true });
    try {
      for (const id of ['a', 'b']) {
        const menu = await openMenu(id);
        fireEvent.click(within(menu).getByRole('menuitem', { name: 'Delete permanently' }));
        fireEvent.click(await screen.findByTestId('detail-permanent-delete-confirm'));
      }
      await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
      expect(screen.getAllByRole('dialog')).toHaveLength(1);
      expect(screen.getByRole('dialog')).toHaveTextContent('Deleting alpha (pc-1, Customer a) now');
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(screen.getByRole('dialog')).toHaveTextContent('Deleting bravo (pc-1, Customer b) now');
    } finally {
      vi.useRealTimers();
    }
  });
});
