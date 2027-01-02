/**
 * What the two lists of script runs (a script's page, a device's Scripts tab)
 * show and ask the server for. Written against the two separate tables, before
 * they became one list, and true for both: the helpers below find an action
 * wherever a row offers it.
 */
import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RecordOrgProvider } from '@/hooks/useRecordOrg';
import DeviceScriptHistory from '../devices/DeviceScriptHistory';
import ScriptExecutionsPage from './ScriptExecutionsPage';
import { useAuthStore } from '../../stores/auth';

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: fetchMock,
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
type Row = Record<string, unknown> & { id: string; status: string };
const run = (id: string, over: Record<string, unknown> = {}): Row => ({
  id, scriptId: 's1', scriptName: 'Disk Cleanup', scriptIsSystem: false, scriptOrgId: 'o1', scriptPartnerId: null,
  deviceId: 'd1', deviceHostname: `host-${id}`, deviceStatus: 'online', status: 'completed', exitCode: 0,
  stdout: `output of ${id}`, startedAt: '2026-08-10T10:00:00.000Z', completedAt: '2026-08-10T10:01:05.000Z', createdAt: '2026-08-10T10:00:00.000Z', ...over,
});
let rows: Row[];
let total: number | undefined;

const mayDo = (...actions: string[]) =>
  useAuthStore.setState({ user: { id: 'u1', permissions: actions.map((action) => ({ resource: 'scripts', action })) } } as never);
const urls = () => fetchMock.mock.calls.map(([url]) => String(url));
const listReads = () => urls().filter((url) => /^\/scripts\/s1\/executions\?|^\/devices\/d1\/scripts\?output=excerpt$/.test(url));
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

beforeEach(() => {
  window.location.hash = '';
  mayDo('read', 'execute');
  rows = [run('a')];
  total = undefined;
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (input: string) => {
    const url = String(input);
    if (url.startsWith('/scripts/s1/executions?')) return json({ data: rows.map(({ stdout: _, ...row }) => row), pagination: { total: total ?? rows.length } });
    if (url === '/devices/d1/scripts?output=excerpt') return json({ data: rows.map(({ deviceId: _, deviceHostname: __, deviceStatus: ___, ...row }) => row) });
    if (url.startsWith('/scripts/executions/')) {
      const id = url.split('/')[3];
      return json(id === 'far' ? run('far') : rows.find((row) => row.id === id) ?? {}, 200);
    }
    if (url === '/scripts/s1') return json({ id: 's1', name: 'Disk Cleanup', language: 'bash', category: 'Care', osTypes: ['linux'], status: 'active' });
    return json({ data: [] });
  });
});
afterEach(() => { vi.useRealTimers(); });

const tableRows = () => [...document.querySelectorAll<HTMLElement>('table tbody tr')];
const ready = () => waitFor(() => expect(tableRows().length).toBeGreaterThan(0));
const showScript = async () => { render(<ScriptExecutionsPage scriptId="s1" />); await ready(); };
const device = (highlight?: string) => (
  <RecordOrgProvider value="o1">
    <DeviceScriptHistory deviceId="d1" deviceName="Front Desk" orgId="o1" timezone="UTC" deviceStatus="online" highlightExecutionId={highlight} />
  </RecordOrgProvider>
);
const showDevice = async (highlight?: string) => { render(device(highlight)); await ready(); };
const allRuns = () => { window.location.hash = '#scripts/view=all'; };
/** What a row offers by name, in the row or in its menu. */
const offers = (row: HTMLElement): string[] => {
  const names = within(row).queryAllByRole('button').map((b) => b.getAttribute('aria-label') || b.textContent || b.title);
  const menu = within(row).queryByRole('button', { name: /^Actions for/ });
  if (menu) { fireEvent.click(menu); names.push(...screen.getAllByRole('menuitem').map((item) => item.textContent ?? '')); fireEvent.click(menu); }
  return names;
};
const openDetails = (row: HTMLElement) =>
  fireEvent.click(within(row).queryByRole('button', { name: /^View details/ }) ?? row);

describe('the runs of a script', () => {
  it('reads the script and the newest 50 runs, and nothing else', async () => {
    await showScript();
    await screen.findByRole('link', { name: 'Disk Cleanup' });
    expect([...new Set(urls())].sort()).toEqual(['/scripts/s1', '/scripts/s1/executions?page=1&limit=50']);
  });

  it('shows the device as a link, the status, the start, the duration and the exit code', async () => {
    await showScript();
    for (const name of [/Device/, /Status/, /Started/, /Duration/, /Exit Code/]) expect(screen.getByRole('columnheader', { name })).toBeInTheDocument();
    const row = tableRows()[0]!;
    expect(within(row).getByRole('link', { name: 'host-a' })).toHaveAttribute('href', '/devices/d1');
    expect(row).toHaveTextContent('Completed');
    expect(row).toHaveTextContent('Aug 10');
    expect(row).toHaveTextContent('1m 5s');
  });

  it('offers Stop and Run again with scripts:execute, and only the details without it', async () => {
    rows = [run('a', { status: 'running', completedAt: null, exitCode: null })];
    await showScript();
    await waitFor(() => expect(offers(tableRows()[0]!).join()).toMatch(/Run again/));
    expect(offers(tableRows()[0]!).join()).toMatch(/Stop/);
    act(() => mayDo('read'));
    expect(offers(tableRows()[0]!).join()).not.toMatch(/Stop|Run again/);
    expect(offers(tableRows()[0]!).join()).toMatch(/View details/);
  });

  it.each([['running', 2_000], ['cancelling', 2_000], ['queued', 30_000], ['pending', 30_000], ['completed', null]])(
    'with a run that is %s it reads again after %s ms', async (status, after) => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      rows = [run('a', { status })];
      await showScript();
      const first = listReads().length;
      await pass((after ?? 60_000) - 900);
      expect(listReads()).toHaveLength(first);
      if (after !== null) { await pass(1_400); expect(listReads()).toHaveLength(first + 1); }
    },
  );

  it('opens the run of a link that is not in the page it read, by its own record', async () => {
    window.location.hash = '#run=far';
    await showScript();
    expect(await screen.findByText('output of far')).toBeInTheDocument();
  });

  it('opens a link with page, size, status, search, period and order', async () => {
    window.location.hash = '#page=2&size=25&status=completed&q=host&period=week&sort=-startedAt';
    total = 27;
    const daysAgo = (days: number) => ({ startedAt: new Date(Date.now() - days * 86_400_000).toISOString() });
    // `old` is out of the period, and `c` is not what was searched for.
    rows = [run('a', daysAgo(3)), run('old', daysAgo(8)), run('b', daysAgo(1)), run('c', { deviceHostname: 'other', ...daysAgo(2) })];
    await showScript();
    await waitFor(() => expect(tableRows().map((row) => within(row).getAllByRole('link')[0]!.textContent)).toEqual(['host-b', 'host-a']));
    expect(listReads().at(-1)).toBe('/scripts/s1/executions?page=2&limit=25&status=completed');
    expect(screen.getByTestId('script-runs-page-only')).toHaveTextContent('this page');
    expect(screen.getByRole('combobox', { name: 'Date range' })).toHaveValue('week');
  });
});

describe('the runs of a device', () => {
  it('reads the newest 50 runs for the organization of the device, and nothing else', async () => {
    await showDevice();
    expect(urls()).toEqual(['/devices/d1/scripts?output=excerpt']);
    expect(fetchMock.mock.calls[0]![1]).toMatchObject({ orgIdOverride: 'o1' });
  });

  it('opens with the latest run of each script, and its last output', async () => {
    rows = [run('a'), run('b', { startedAt: '2026-08-09T10:00:00.000Z', stdout: 'older' })];
    await showDevice();
    expect(tableRows()).toHaveLength(1);
    expect(tableRows()[0]).toHaveTextContent('2 runs');
    expect(tableRows()[0]).toHaveTextContent('output of a');
  });

  it('shows all runs with the script as a link, where it comes from, the status, the times and the duration', async () => {
    allRuns();
    await showDevice();
    for (const name of [/Script/, /Status/, /Started/, /Completed/, /Duration/]) expect(screen.getByRole('columnheader', { name })).toBeInTheDocument();
    const row = tableRows()[0]!;
    expect(within(row).getByRole('link', { name: 'Disk Cleanup' })).toHaveAttribute('href', '/scripts/s1');
    expect(row).toHaveTextContent('Organization');
    expect(row).toHaveTextContent('Completed');
    expect(row).toHaveTextContent('1m 5s');
  });

  it('offers Stop only with scripts:execute', async () => {
    allRuns();
    rows = [run('a', { status: 'running', completedAt: null, exitCode: null })];
    await showDevice();
    expect(offers(tableRows()[0]!).join()).toMatch(/Stop/);
    act(() => mayDo('read'));
    expect(offers(tableRows()[0]!).join()).not.toMatch(/Stop/);
  });

  it.each([['running', 2_000], ['cancelling', 2_000], ['queued', 10_000], ['completed', 10_000]])(
    'with a run that is %s it reads again after %s ms', async (status, after) => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      rows = [run('a', { status })];
      await showDevice();
      await pass(after - 900);
      expect(listReads()).toHaveLength(1);
      await pass(1_400);
      expect(listReads()).toHaveLength(2);
    },
  );

  it('keeps the view in the address, and follows a link to it', async () => {
    await showDevice();
    fireEvent.click(screen.getByTestId('device-scripts-view-all'));
    expect(window.location.hash).toBe('#scripts/view=all');
    fireEvent.click(screen.getByTestId('device-scripts-view-latest'));
    expect(window.location.hash).toBe('#scripts/view=latest');
  });

  it('opens the run of a link among its rows, in the view of all runs', async () => {
    window.location.hash = '#scripts/b';
    rows = [run('a'), run('b', { startedAt: '2026-08-09T10:00:00.000Z' })];
    await showDevice('b');
    expect(await screen.findByText('output of b')).toBeInTheDocument();
    expect(screen.getByTestId('device-scripts-view-all')).toHaveAttribute('aria-pressed', 'true');
  });

  it('says that only the newest 50 are there, and only then', async () => {
    rows = Array.from({ length: 50 }, (_, i) => run(`r${i}`));
    await showDevice();
    expect(screen.getByText(/newest 50 script runs/)).toBeInTheDocument();
  });

  it('shows the output and the run context of a run', async () => {
    allRuns();
    rows = [run('a', { runAs: 'system' })];
    await showDevice();
    openDetails(tableRows()[0]!);
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('output of a');
    expect(within(dialog).getByTestId('run-context-chip')).toHaveTextContent('System');
  });
});
