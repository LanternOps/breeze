import '@/lib/i18n';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ScriptExecution } from './scriptRun';
import ExecutionDetails from './ExecutionDetails';
import { choose, menuOf, row, rowIds, showScriptRuns, signIn, sortBy } from './runListKit';

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()), registerOrgIdProvider: vi.fn(), fetchWithAuth: fetchMock,
}));
vi.mock('../shared/list/ListCards', () => ({ ListCards: () => null }));

const show = (runs: ScriptExecution[], total?: number) => showScriptRuns(fetchMock, runs, total);
const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000).toISOString();

const run = (over: Partial<ScriptExecution> = {}): ScriptExecution => ({
  id: 'e1', scriptId: 's1', scriptName: 'Disk Cleanup', deviceId: 'd1',
  deviceHostname: 'alpha-01', deviceDisplayName: 'Front desk', status: 'completed',
  startedAt: minutesAgo(5), completedAt: minutesAgo(4), createdAt: minutesAgo(6), exitCode: 0, ...over,
});

beforeEach(() => { window.location.hash = ''; signIn(); });

describe('the period filter', () => {
  it('keeps a run that waits for its device, by the time it was asked for', async () => {
    await show([
      run({ id: 'new', status: 'queued', startedAt: null, completedAt: undefined, exitCode: null, createdAt: minutesAgo(10) }),
      run({ id: 'old', status: 'queued', startedAt: null, completedAt: undefined, exitCode: null, createdAt: minutesAgo(600) }),
    ]);
    fireEvent.change(screen.getByRole('combobox', { name: 'Date range' }), { target: { value: 'hour' } });
    expect(screen.getByTestId('execution-status-new')).toBeInTheDocument();
    expect(screen.queryByTestId('execution-status-old')).toBeNull();
  });

  it('says of a waiting run when it was asked for', async () => {
    await show([run({ status: 'queued', startedAt: null, completedAt: undefined })]);
    expect(screen.getByText(/^Requested /)).toBeInTheDocument();
  });
});

describe('a run without an exit code', () => {
  // The API sends null, not undefined: it drew an empty red mark.
  const never = run({ status: 'failed', exitCode: null });

  it('says so in the list, not an empty mark', async () => {
    await show([never]);
    expect(row('e1').querySelectorAll('td')[5]).toHaveTextContent('Not reported');
  });

  it('says so in the details', async () => {
    render(<ExecutionDetails execution={never} onClose={() => {}} />);
    expect(screen.getByText('Exit Code').parentElement).toHaveTextContent('Not reported');
  });
});

describe('why a run failed', () => {
  const failed = run({ status: 'timeout', errorMessage: 'No response from the agent' });

  it('is on the row', async () => {
    await show([failed]);
    expect(screen.getByText('No response from the agent')).toBeInTheDocument();
  });

  it('is in the details', async () => {
    render(<ExecutionDetails execution={failed} onClose={() => {}} />);
    expect(screen.getByTestId('execution-reason')).toHaveTextContent('No response from the agent');
  });

  it('is not said of a run that completed', async () => {
    await show([run({ errorMessage: 'left over' })]);
    expect(screen.queryByText('left over')).toBeNull();
  });
});

describe('Run again on the row', () => {
  it('opens the run dialog and not the details', async () => {
    await show([run()]);
    await choose('e1', 'Run again');
    await waitFor(() => expect(screen.getByRole('dialog')).toHaveTextContent('Disk Cleanup'));
    expect(screen.queryByRole('dialog', { name: 'Execution Details' })).toBeNull();
  });

  it('is not there without the permission to run scripts', async () => {
    signIn(['read']);
    await show([run()]);
    expect(menuOf('e1')).toEqual([]);
  });
});

describe('the details window', () => {
  it('names the device as the list does, as a link to it', async () => {
    render(<ExecutionDetails execution={run()} onClose={() => {}} />);
    expect(screen.getByRole('link', { name: 'Front desk' })).toHaveAttribute('href', '/devices/d1');
    expect(screen.getByText('alpha-01')).toBeInTheDocument();
  });

  it('is a dialog that Escape closes', async () => {
    const onClose = vi.fn();
    render(<ExecutionDetails execution={run()} onClose={onClose} />);
    fireEvent.keyDown(screen.getByRole('dialog', { name: 'Execution Details' }), { key: 'Escape' });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('stays open when Escape closes only the question whether to stop', async () => {
    window.location.hash = '#run=e1';
    await show([run({ status: 'running', completedAt: undefined })]);
    fireEvent.click(await screen.findByTestId('cancel-execution'));
    fireEvent.keyDown(screen.getByTestId('confirm-stop'), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('confirm-stop')).toBeNull());
    expect(screen.getByRole('dialog', { name: 'Execution Details' })).toBeInTheDocument();
  });
});

describe('the question before a stop', () => {
  const going = run({ status: 'running', completedAt: undefined });
  it('names the device from the list', async () => {
    await show([going]);
    await choose('e1', 'Stop');
    expect(within(screen.getByRole('dialog')).getByText(/stop Disk Cleanup on Front desk/)).toBeInTheDocument();
  });
});

describe('the look at the page lives in the address', () => {
  const rows = [
    run({ id: 'a', deviceHostname: 'alpha', deviceDisplayName: null, exitCode: 3 }),
    run({ id: 'b', deviceHostname: 'beta', deviceDisplayName: null, exitCode: 9 }),
    run({ id: 'c', deviceHostname: 'gamma', deviceDisplayName: null, exitCode: 5 }),
  ];

  it('writes the search, the period and the sorting, and leaves the page and status', async () => {
    window.location.hash = '#page=2&status=failed';
    await show(rows.map((entry) => ({ ...entry, status: 'failed' as const })), 90);
    sortBy('Exit Code');
    fireEvent.change(screen.getByTestId('script-runs-search'), { target: { value: 'a, b' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Date range' }), { target: { value: 'week' } });
    expect(window.location.hash).toBe('#sort=exitCode.asc&page=2&size=50&q=a%2C%20b&period=week&status=failed');
    expect(screen.getByTestId('script-runs-search')).toHaveValue('a, b');
  });

  it('opens a link with them', async () => {
    window.location.hash = '#q=a&period=week&sort=-exitCode';
    await show(rows);
    await waitFor(() => expect(rowIds()).toEqual(['b', 'c', 'a']));
    expect(screen.getByRole('combobox', { name: 'Date range' })).toHaveValue('week');
  });

  it('falls back on what it does not know', async () => {
    window.location.hash = '#period=century&sort=colour';
    await show(rows);
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Date range' })).toHaveValue('all'));
    expect(rowIds()).toEqual(['a', 'b', 'c']);
  });
});
