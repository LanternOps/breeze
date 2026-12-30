import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import ExecutionHistory, { type ScriptExecution } from './ExecutionHistory';
import ExecutionDetails from './ExecutionDetails';
import type { Permission } from '@/stores/auth';

vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

const onePage = {
  page: 1, pageSize: 50, total: 1, status: 'all',
  onPageChange: vi.fn(), onPageSizeChange: vi.fn(), onStatusChange: vi.fn(),
} as const;
const mayRun: Permission[] = [{ resource: 'scripts', action: 'execute' }];
const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000).toISOString();

const run = (over: Partial<ScriptExecution> = {}): ScriptExecution => ({
  id: 'e1', scriptId: 's1', scriptName: 'Disk Cleanup', deviceId: 'd1',
  deviceHostname: 'alpha-01', deviceDisplayName: 'Front desk', status: 'completed',
  startedAt: minutesAgo(5), completedAt: minutesAgo(4), createdAt: minutesAgo(6), exitCode: 0, ...over,
});

beforeEach(() => { window.location.hash = ''; });

describe('the period filter', () => {
  it('keeps a run that waits for its device, by the time it was asked for', () => {
    render(<ExecutionHistory {...onePage} total={2} executions={[
      run({ id: 'new', status: 'queued', startedAt: null, completedAt: undefined, exitCode: null, createdAt: minutesAgo(10) }),
      run({ id: 'old', status: 'queued', startedAt: null, completedAt: undefined, exitCode: null, createdAt: minutesAgo(600) }),
    ]} />);
    fireEvent.change(screen.getByRole('combobox', { name: 'Date range' }), { target: { value: 'hour' } });
    expect(screen.getByTestId('execution-status-new')).toBeInTheDocument();
    expect(screen.queryByTestId('execution-status-old')).toBeNull();
  });

  it('says of a waiting run when it was asked for', () => {
    render(<ExecutionHistory {...onePage} executions={[run({ status: 'queued', startedAt: null, completedAt: undefined })]} />);
    expect(screen.getByText(/^Requested /)).toBeInTheDocument();
  });
});

describe('a run without an exit code', () => {
  // The API sends null, not undefined: it drew an empty red mark.
  const never = run({ status: 'failed', exitCode: null });

  it('shows a dash in the list, not an empty mark', () => {
    render(<ExecutionHistory {...onePage} executions={[never]} />);
    const cell = screen.getByRole('table').querySelectorAll('tbody td')[5]!;
    expect(cell).toHaveTextContent(/^-$/);
  });

  it('shows a dash in the details', () => {
    render(<ExecutionDetails execution={never} isOpen onClose={() => {}} />);
    expect(screen.getByText('Exit Code').parentElement).toHaveTextContent(/^Exit Code-$/);
  });
});

describe('why a run failed', () => {
  const failed = run({ status: 'timeout', errorMessage: 'No response from the agent' });

  it('is on the row', () => {
    render(<ExecutionHistory {...onePage} executions={[failed]} />);
    expect(screen.getByText('No response from the agent')).toBeInTheDocument();
  });

  it('is in the details', () => {
    render(<ExecutionDetails execution={failed} isOpen onClose={() => {}} />);
    expect(screen.getByTestId('execution-reason')).toHaveTextContent('No response from the agent');
  });

  it('is not said of a run that completed', () => {
    render(<ExecutionHistory {...onePage} executions={[run({ errorMessage: 'left over' })]} />);
    expect(screen.queryByText('left over')).toBeNull();
  });
});

describe('Run again on the row', () => {
  it('names the device and hands over the run, without opening it', () => {
    const onRunAgain = vi.fn();
    const onViewDetails = vi.fn();
    render(<ExecutionHistory {...onePage} executions={[run()]} onRunAgain={onRunAgain} onViewDetails={onViewDetails} />);
    fireEvent.click(screen.getByRole('button', { name: 'Run again on Front desk' }));
    expect(onRunAgain).toHaveBeenCalledWith(expect.objectContaining({ id: 'e1' }));
    expect(onViewDetails).not.toHaveBeenCalled();
  });

  it('is not there where the page gives no way to run', () => {
    render(<ExecutionHistory {...onePage} executions={[run()]} />);
    expect(screen.queryByRole('button', { name: /Run again/ })).toBeNull();
  });
});

describe('the details window', () => {
  it('names the device as the list does, as a link to it', () => {
    render(<ExecutionDetails execution={run()} isOpen onClose={() => {}} />);
    expect(screen.getByRole('link', { name: 'Front desk' })).toHaveAttribute('href', '/devices/d1');
    expect(screen.getByText('alpha-01')).toBeInTheDocument();
  });

  it('is a dialog that Escape closes', () => {
    const onClose = vi.fn();
    render(<ExecutionDetails execution={run()} isOpen onClose={onClose} />);
    fireEvent.keyDown(screen.getByRole('dialog', { name: 'Execution Details' }), { key: 'Escape' });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('stays open when Escape closes only the question whether to stop', async () => {
    const onClose = vi.fn();
    render(<ExecutionDetails execution={run({ status: 'running', completedAt: undefined })} isOpen onClose={onClose} onCancel={vi.fn()} permissions={mayRun} />);
    fireEvent.click(screen.getByTestId('cancel-execution'));
    fireEvent.keyDown(screen.getByTestId('confirm-stop'), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('confirm-stop')).toBeNull());
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog', { name: 'Execution Details' })).toBeInTheDocument();
  });
});

describe('the question before a stop', () => {
  const going = run({ status: 'running', completedAt: undefined });
  it('names the device from the list', () => {
    render(<ExecutionHistory {...onePage} executions={[going]} onCancel={vi.fn()} permissions={mayRun} />);
    fireEvent.click(screen.getByTestId('cancel-execution-e1'));
    expect(within(screen.getByRole('dialog')).getByText(/stop Disk Cleanup on Front desk/)).toBeInTheDocument();
  });
});

describe('the look at the page lives in the address', () => {
  const rows = [
    run({ id: 'a', deviceHostname: 'alpha', deviceDisplayName: null, exitCode: 3 }),
    run({ id: 'b', deviceHostname: 'beta', deviceDisplayName: null, exitCode: 9 }),
    run({ id: 'c', deviceHostname: 'gamma', deviceDisplayName: null, exitCode: 5 }),
  ];
  const shown = () => screen.queryAllByTestId(/^execution-status-/).map((el) => el.dataset.testid!.slice(-1));

  it('writes the search, the period and the sorting, and leaves the page and status', () => {
    window.location.hash = '#page=2&status=failed';
    render(<ExecutionHistory {...onePage} executions={rows} />);
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'a, b' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Date range' }), { target: { value: 'week' } });
    fireEvent.click(screen.getByRole('button', { name: /Sort by Exit Code/ }));
    expect(window.location.hash).toBe('#page=2&status=failed&q=a%2C%20b&period=week&sort=exitCode');
    expect(screen.getByRole('searchbox')).toHaveValue('a, b');
  });

  it('opens a link with them', async () => {
    window.location.hash = '#q=a&period=week&sort=-exitCode';
    render(<ExecutionHistory {...onePage} executions={rows} />);
    await waitFor(() => expect(shown()).toEqual(['b', 'c', 'a']));
    expect(screen.getByRole('combobox', { name: 'Date range' })).toHaveValue('week');
  });

  it('falls back on what it does not know', async () => {
    window.location.hash = '#period=century&sort=colour';
    render(<ExecutionHistory {...onePage} executions={rows} />);
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Date range' })).toHaveValue('all'));
    expect(shown()).toEqual(['a', 'b', 'c']);
  });
});
